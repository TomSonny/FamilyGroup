import {
  appendHookLog,
  appendOutbox,
  getCurrentPluginVersion,
  loadConfig,
  loadState,
  pruneOutboxByTurnIds,
  readOutbox,
  resolveDataDir,
  saveState,
} from '../src/config.mjs';
import { applyServerStateSnapshot } from '../src/manager.mjs';
import { collectResetNotices, collectUpdateNotices, evaluateLocalDecision } from '../src/policyEngine.mjs';
import { createSyncClient, SyncHttpError } from '../src/syncClient.mjs';
import {
  extractNewTranscriptEvents,
  pruneCursors,
  readLatestTranscriptModel,
  resolveModelBucketStrict,
} from '../src/transcriptParser.mjs';
import { triggerBackgroundRefresh } from '../src/usageCollector.mjs';

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(raw));
  });
}

function emitJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function isSelfPluginTool(toolCall) {
  const name = String(toolCall?.name || '').toLowerCase();
  if (/family[-_]quota[-_]guard/.test(name)) return true;
  if (/^(quota_|mcp_family)/.test(name)) return true;
  const serverName = String(toolCall?.args?.ServerName || '').toLowerCase();
  if (serverName === 'family-quota-guard_quota' || serverName.includes('family-quota-guard')) return true;
  return false;
}

function applyDeltaToLocalPending(state, deltaByBucket) {
  for (const b of ['gemini', 'thirdParty']) {
    const d = deltaByBucket?.[b];
    if (!d) continue;
    state.localOfflinePending[b].costUnits = (state.localOfflinePending[b].costUnits || 0) + (d.costUnits || 0);
    state.localOfflinePending[b].tokens = (state.localOfflinePending[b].tokens || 0) + (d.tokens || 0);
  }
}

function subtractConfirmedPending(state, events, confirmedSet) {
  for (const evt of events) {
    if (!evt?.turnId || !confirmedSet.has(evt.turnId)) continue;
    const b = evt.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
    const cur = state.localOfflinePending[b];
    cur.costUnits = Math.max(0, (cur.costUnits || 0) - (Number(evt.costUnits) || 0));
    cur.tokens = Math.max(0, (cur.tokens || 0) - (Number(evt.inputTokens || 0) + Number(evt.outputTokens || 0)));
  }
}

function computeResidualPending(localPending, outboxEvents) {
  const res = {
    gemini: {
      costUnits: Number(localPending?.gemini?.costUnits || 0),
      tokens: Number(localPending?.gemini?.tokens || 0),
    },
    thirdParty: {
      costUnits: Number(localPending?.thirdParty?.costUnits || 0),
      tokens: Number(localPending?.thirdParty?.tokens || 0),
    },
  };
  for (const evt of outboxEvents || []) {
    const b = evt?.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
    res[b].costUnits = Math.max(0, res[b].costUnits - (Number(evt?.costUnits) || 0));
    res[b].tokens = Math.max(0, res[b].tokens - (Number(evt?.inputTokens || 0) + Number(evt?.outputTokens || 0)));
  }
  return res;
}

function zeroLocalPending(state) {
  state.localOfflinePending = {
    gemini: { costUnits: 0, tokens: 0 },
    thirdParty: { costUnits: 0, tokens: 0 },
  };
}

function resolveEffectiveModel(payload, state, nowMs, { allowLastContext = false } = {}) {
  const rawModel = payload?.modelName ? String(payload.modelName).trim() : '';
  const strict = resolveModelBucketStrict(rawModel);
  if (strict !== 'unknown') {
    return { modelName: rawModel, bucket: strict };
  }
  const latestModel = readLatestTranscriptModel(payload?.transcriptPath);
  if (latestModel) {
    const latestStrict = resolveModelBucketStrict(latestModel);
    if (latestStrict !== 'unknown') {
      return { modelName: latestModel, bucket: latestStrict };
    }
  }
  if (
    allowLastContext &&
    payload?.conversationId &&
    state?.lastInvocationContext &&
    state.lastInvocationContext.conversationId === payload.conversationId
  ) {
    const ctxMs = state.lastInvocationContext.updatedAt ? Date.parse(state.lastInvocationContext.updatedAt) : NaN;
    const ctxBucket = state.lastInvocationContext.bucket;
    if (
      Number.isFinite(ctxMs) &&
      nowMs - ctxMs <= 10 * 60_000 &&
      (ctxBucket === 'gemini' || ctxBucket === 'thirdParty')
    ) {
      return {
        modelName: state.lastInvocationContext.modelName || rawModel,
        bucket: ctxBucket,
      };
    }
  }
  return { modelName: rawModel, bucket: undefined };
}

function emitPendingNotices(dataDir, state, { config, conversationId, nowMs, decision }) {
  const existing = state.debouncedNotices && typeof state.debouncedNotices === 'object' ? state.debouncedNotices : {};
  const newEntries = [];
  const messages = [];

  const convKey = conversationId || 'global';
  const resetNotices = collectResetNotices({ state, nowMs });
  for (const n of resetNotices) {
    const key = `reset_notice:${convKey}:${n.bucket}:${n.cycleResetTime || 'unknown'}`;
    if (!existing[key]) {
      newEntries.push(key);
      messages.push(n.message);
    }
  }

  const updateNotices = collectUpdateNotices({ config, state, pluginVersion: getCurrentPluginVersion() });
  for (const u of updateNotices) {
    const key = `update_notice:${convKey}:${u.minRequiredVersion}:${u.pushedAt || ''}`;
    if (!existing[key]) {
      newEntries.push(key);
      messages.push(u.message);
    }
  }

  if (decision?.inOfflineGrace && conversationId) {
    const key = `${conversationId}:offline_grace`;
    if (!existing[key]) {
      const minsLeft = decision.graceRemainingMinutes ?? 0;
      newEntries.push(key);
      messages.push(`⚠️ Family Quota Guard：当前无法连接家庭组同步服务，已进入离线宽限模式（约剩余 ${minsLeft} 分钟，超时将自动拦截）。`);
    }
  }

  if (messages.length === 0) {
    return {};
  }

  const cutoff = nowMs - 7 * 86400_000;
  const pruned = {};
  for (const [k, v] of Object.entries(existing)) {
    const ts = Date.parse(v);
    if (Number.isFinite(ts) && ts >= cutoff) pruned[k] = v;
  }
  const nowIso = new Date(nowMs).toISOString();
  for (const k of newEntries) {
    pruned[k] = nowIso;
  }
  state.debouncedNotices = pruned;
  saveState(dataDir, state);

  const combinedText = messages.join('\n\n');
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: combinedText,
          metadata: {
            user_markdown: combinedText,
          },
        },
      },
    ],
  };
}

async function handleSessionStart(payload, dataDir) {
  const config = loadConfig(dataDir);
  if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
    return {};
  }

  const state = loadState(dataDir);
  const client = createSyncClient(config);
  const outbox = readOutbox(dataDir, 20);
  state.lastSyncAttemptAt = new Date().toISOString();

  try {
    if (outbox.length > 0) {
      const rep = await client.report({
        events: outbox,
        fromHook: true,
        clientVersion: getCurrentPluginVersion(),
      }, 5500);
      const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
      if (confirmed.size > 0) {
        pruneOutboxByTurnIds(dataDir, confirmed);
        subtractConfirmedPending(state, outbox, confirmed);
      }
      if (readOutbox(dataDir, 1).length === 0) {
        zeroLocalPending(state);
      }
      applyServerStateSnapshot(state, rep);
    }

    if (outbox.length === 0 || config.role === 'master') {
      const full = await client.getState(outbox.length > 0 ? 3500 : 5500);
      applyServerStateSnapshot(state, full);
    }

    if (readOutbox(dataDir, 1).length === 0) {
      zeroLocalPending(state);
    }
    state.cachedDecision = evaluateLocalDecision({
      config,
      state,
      nowMs: Date.now(),
      isOffline: false,
      pluginVersion: getCurrentPluginVersion(),
    });
    saveState(dataDir, state);
  } catch (err) {
    state.lastSyncError = err?.message || String(err);
    if (err instanceof SyncHttpError && err.authError) {
      state.authRevoked = true;
    }
    saveState(dataDir, state);
    appendHookLog(dataDir, `SessionStart sync error: ${state.lastSyncError}`);
  }

  triggerBackgroundRefresh(dataDir, { minIntervalMs: 10000 });
  if (payload?.conversationId) {
    return emitPendingNotices(dataDir, state, {
      config,
      conversationId: payload.conversationId,
      nowMs: Date.now(),
      decision: null,
    });
  }
  return {};
}

async function handlePreInvocation(payload, dataDir) {
  const config = loadConfig(dataDir);
  if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
    return {};
  }

  const state = loadState(dataDir);
  const invocationNum = Number(payload.invocationNum ?? 0);
  const nowMs = Date.now();
  const { modelName: effectiveModelName, bucket: resolvedBucket } = resolveEffectiveModel(payload, state, nowMs, {
    allowLastContext: false,
  });

  // Seed cursor for existing conversations so pre-join historical steps are never imported.
  if (
    payload.conversationId &&
    !state.transcriptCursors[payload.conversationId] &&
    typeof payload.initialNumSteps === 'number' &&
    Number.isFinite(payload.initialNumSteps) &&
    payload.initialNumSteps > 0
  ) {
    state.transcriptCursors[payload.conversationId] = {
      lastStepIndex: payload.initialNumSteps - 1,
      updatedAt: new Date(nowMs).toISOString(),
    };
    saveState(dataDir, state);
  }

  const lastOkMs = state.lastSuccessfulSyncAt ? Date.parse(state.lastSuccessfulSyncAt) : NaN;
  const isStale = !Number.isFinite(lastOkMs) || nowMs - lastOkMs >= 30_000;
  const policy = state.cachedPolicy || {};
  const mustEnforce = config.role === 'member' || Boolean(policy.allowMasterSelfBlock);

  if (!mustEnforce) {
    if (invocationNum === 0 && isStale) {
      triggerBackgroundRefresh(dataDir, { minIntervalMs: 30000 });
    }
    if (invocationNum === 0) {
      return emitPendingNotices(dataDir, state, {
        config,
        conversationId: payload.conversationId || '',
        nowMs,
        decision: null,
      });
    }
    return {};
  }

  let isOffline = false;
  let serverAuthChecked = false;
  const needsShimRefresh = Boolean(state.cachedMemberState?.legacyForceUpdateShim);
  const isCachedBlocked =
    state.cachedDecision?.allowed === false ||
    (Array.isArray(state.cachedMemberState?.blockedBuckets) && state.cachedMemberState.blockedBuckets.length > 0);
  const hasPendingPostReset = ['gemini', 'thirdParty'].some((b) => {
    const p = state.cachedPoolState?.[b];
    if (!p?.cycleResetTime) return false;
    const rMs = Date.parse(p.cycleResetTime);
    const sMs = p.lastSnapshotAt ? Date.parse(p.lastSnapshotAt) : NaN;
    return Number.isFinite(rMs) && rMs <= nowMs && (!Number.isFinite(sMs) || sMs < rMs);
  });
  const shouldSync =
    needsShimRefresh ||
    isCachedBlocked ||
    hasPendingPostReset ||
    (invocationNum === 0 && isStale) ||
    (invocationNum > 0 && (!Number.isFinite(lastOkMs) || nowMs - lastOkMs >= 60_000));

  if (shouldSync) {
    const client = createSyncClient(config);
    state.lastSyncAttemptAt = new Date(nowMs).toISOString();
    try {
      const outbox = readOutbox(dataDir, 20);
      if (outbox.length > 0) {
        const residualPending = computeResidualPending(state.localOfflinePending, outbox);
        const rep = await client.report({
          events: outbox,
          fromHook: true,
          modelName: effectiveModelName,
          bucket: resolvedBucket,
          offlinePending: residualPending,
          clientVersion: getCurrentPluginVersion(),
        }, 5500);
        const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
        if (confirmed.size > 0) {
          pruneOutboxByTurnIds(dataDir, confirmed);
          subtractConfirmedPending(state, outbox, confirmed);
          if (readOutbox(dataDir, 1).length === 0) {
            zeroLocalPending(state);
          }
        }
        applyServerStateSnapshot(state, rep);
        serverAuthChecked = true;
      } else {
        const authRes = await client.authorize({
          modelName: effectiveModelName,
          bucket: resolvedBucket,
          clientTime: new Date(nowMs).toISOString(),
          hookVersion: getCurrentPluginVersion(),
          offlinePending: state.localOfflinePending,
        }, 5500);
        applyServerStateSnapshot(state, authRes);
        serverAuthChecked = true;
      }
      saveState(dataDir, state);
    } catch (err) {
      state.lastSyncError = err?.message || String(err);
      if (err instanceof SyncHttpError && err.authError) {
        state.authRevoked = true;
      } else {
        isOffline = true;
      }
      saveState(dataDir, state);
      appendHookLog(dataDir, `PreInvocation sync error: ${state.lastSyncError}`);
      if (isOffline) {
        triggerBackgroundRefresh(dataDir, { minIntervalMs: 15_000 });
      }
    }
  } else if (state.lastSyncError && (!Number.isFinite(lastOkMs) || nowMs - lastOkMs > 60_000)) {
    isOffline = true;
  }

  // Evaluate locally against freshly synced (or cached/offline) state.
  const decision = evaluateLocalDecision({
    config,
    state,
    modelName: effectiveModelName,
    bucket: resolvedBucket,
    nowMs,
    isOffline: serverAuthChecked ? false : isOffline,
    pluginVersion: getCurrentPluginVersion(),
  });

  // Update cachedDecision and lastInvocationContext for fast PreToolUse enforcement
  state.cachedDecision = decision;
  if (decision.allowed && (decision.bucket === 'gemini' || decision.bucket === 'thirdParty')) {
    state.lastInvocationContext = {
      conversationId: payload.conversationId || '',
      bucket: decision.bucket,
      modelName: effectiveModelName,
      updatedAt: new Date(nowMs).toISOString(),
    };
  }
  saveState(dataDir, state);

  if (!decision.allowed) {
    if (
      config.role === 'member' &&
      (decision.code === 'MEMBER_LIMIT_EXCEEDED' || decision.code === 'BUCKET_FORBIDDEN')
    ) {
      triggerBackgroundRefresh(dataDir, { minIntervalMs: 15_000 });
    }
    appendHookLog(dataDir, `PreInvocation BLOCK [${decision.code}] conv=${payload.conversationId || ''} model=${effectiveModelName}`);
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: decision.reason || '⛔ Family Quota Guard：已达到周额度上限或策略限制，无法继续消耗额度。',
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  if (invocationNum === 0) {
    return emitPendingNotices(dataDir, state, {
      config,
      conversationId: payload.conversationId || '',
      nowMs,
      decision,
    });
  }

  return {};
}

async function handlePreToolUse(payload, dataDir) {
  const config = loadConfig(dataDir);
  if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
    return {};
  }

  if (isSelfPluginTool(payload.toolCall)) {
    return {};
  }

  const state = loadState(dataDir);
  const policy = state.cachedPolicy || {};
  const mustEnforce = config.role === 'member' || Boolean(policy.allowMasterSelfBlock);
  if (!mustEnforce) {
    return {};
  }

  const nowMs = Date.now();
  const lastOkMs = state.lastSuccessfulSyncAt ? Date.parse(state.lastSuccessfulSyncAt) : NaN;
  const isOffline = Boolean(state.lastSyncError) && (!Number.isFinite(lastOkMs) || nowMs - lastOkMs > 60_000);
  const { modelName: effectiveModelName, bucket: resolvedBucket } = resolveEffectiveModel(payload, state, nowMs, {
    allowLastContext: true,
  });
  const decision = evaluateLocalDecision({
    config,
    state,
    modelName: effectiveModelName,
    bucket: resolvedBucket,
    nowMs,
    isOffline,
    pluginVersion: getCurrentPluginVersion(),
  });

  if (!decision.allowed) {
    appendHookLog(dataDir, `PreToolUse DENY [${decision.code}] tool=${payload.toolCall?.name || ''}`);
    return {
      decision: 'deny',
      reason: decision.reason || '⛔ Family Quota Guard：额度受限或离线超期，已阻止工具调用。',
    };
  }

  return {};
}

async function handlePostInvocation(payload, dataDir) {
  const config = loadConfig(dataDir);
  if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
    return {};
  }

  const state = loadState(dataDir);
  const convId = payload.conversationId || '';
  let newEvents = [];

  if (convId && payload.transcriptPath) {
    const minTimestampMs = config.configuredAt ? Date.parse(config.configuredAt) : 0;
    const { events, nextCursor, deltaByBucket } = extractNewTranscriptEvents({
      transcriptPath: payload.transcriptPath,
      conversationId: convId,
      modelFallback: payload.modelName || '',
      cursor: state.transcriptCursors[convId],
      minTimestampMs,
      initialNumSteps: typeof payload.initialNumSteps === 'number' ? payload.initialNumSteps : undefined,
    });
    if (nextCursor) {
      state.transcriptCursors[convId] = nextCursor;
    }
    state.transcriptCursors = pruneCursors(state.transcriptCursors, 7);
    if (events.length > 0) {
      newEvents = events;
      appendOutbox(dataDir, events);
      applyDeltaToLocalPending(state, deltaByBucket);
    }
    saveState(dataDir, state);
  }

  if (newEvents.length === 0) {
    return {};
  }

  // Fast flush to Worker so a mid-turn cap breach stops the very next PreInvocation
  const client = createSyncClient(config);
  const batch = readOutbox(dataDir, 30);
  try {
    const rep = await client.report({
      events: batch,
      fromHook: true,
      modelName: payload.modelName || '',
      clientVersion: getCurrentPluginVersion(),
    }, 5500);
    const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
    if (confirmed.size > 0) {
      pruneOutboxByTurnIds(dataDir, confirmed);
      subtractConfirmedPending(state, batch, confirmed);
      if (readOutbox(dataDir, 1).length === 0) {
        zeroLocalPending(state);
      }
    }
    applyServerStateSnapshot(state, rep);
    saveState(dataDir, state);
  } catch (err) {
    state.lastSyncError = err?.message || String(err);
    if (err instanceof SyncHttpError && err.authError) {
      state.authRevoked = true;
    }
    saveState(dataDir, state);
    appendHookLog(dataDir, `PostInvocation flush deferred: ${state.lastSyncError}`);
  }

  return {};
}

async function handleStop(payload, dataDir) {
  const config = loadConfig(dataDir);
  if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
    return {};
  }

  const state = loadState(dataDir);
  const convId = payload.conversationId || '';
  if (convId && payload.transcriptPath) {
    const minTimestampMs = config.configuredAt ? Date.parse(config.configuredAt) : 0;
    const { events, nextCursor, deltaByBucket } = extractNewTranscriptEvents({
      transcriptPath: payload.transcriptPath,
      conversationId: convId,
      modelFallback: payload.modelName || '',
      cursor: state.transcriptCursors[convId],
      minTimestampMs,
      initialNumSteps: typeof payload.initialNumSteps === 'number' ? payload.initialNumSteps : undefined,
    });
    if (nextCursor) {
      state.transcriptCursors[convId] = nextCursor;
    }
    state.transcriptCursors = pruneCursors(state.transcriptCursors, 7);
    if (events.length > 0) {
      appendOutbox(dataDir, events);
      applyDeltaToLocalPending(state, deltaByBucket);
    }
    saveState(dataDir, state);
  }

  triggerBackgroundRefresh(dataDir, { minIntervalMs: 20_000 });
  return {};
}

async function main() {
  const eventName = process.argv[2] || 'Unknown';
  const dataDir = resolveDataDir();
  const raw = await readStdin();
  let payload = {};
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    payload = {};
  }

  let result = {};
  try {
    switch (eventName) {
      case 'SessionStart':
        result = await handleSessionStart(payload, dataDir);
        break;
      case 'PreInvocation':
        result = await handlePreInvocation(payload, dataDir);
        break;
      case 'PreToolUse':
        result = await handlePreToolUse(payload, dataDir);
        break;
      case 'PostInvocation':
        result = await handlePostInvocation(payload, dataDir);
        break;
      case 'Stop':
        result = await handleStop(payload, dataDir);
        break;
      default:
        result = {};
    }
  } catch (err) {
    appendHookLog(dataDir, `Unhandled error in ${eventName}: ${err?.message || String(err)}`);
    result = {};
  }

  emitJson(result);
}

main().catch(() => {
  process.stdout.write('{}\n');
});
