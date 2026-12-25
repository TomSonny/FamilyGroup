import {
  appendHookLog,
  appendOutbox,
  loadConfig,
  loadState,
  PLUGIN_VERSION,
  pruneOutboxByTurnIds,
  readOutbox,
  resolveDataDir,
  saveState,
} from '../src/config.mjs';
import { applyServerStateSnapshot } from '../src/manager.mjs';
import { evaluateLocalDecision } from '../src/policyEngine.mjs';
import { createSyncClient, SyncHttpError } from '../src/syncClient.mjs';
import { extractNewTranscriptEvents, pruneCursors } from '../src/transcriptParser.mjs';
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

async function handleSessionStart(dataDir) {
  const config = loadConfig(dataDir);
  if (config.role !== 'unconfigured' && config.workerUrl && config.token) {
    triggerBackgroundRefresh(dataDir, { minIntervalMs: 10000 });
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
  const modelName = payload.modelName || '';
  const nowMs = Date.now();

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
    return {};
  }

  let isOffline = false;
  let serverAuthChecked = false;

  if (invocationNum === 0 && isStale) {
    const client = createSyncClient(config);
    state.lastSyncAttemptAt = new Date(nowMs).toISOString();
    try {
      const outbox = readOutbox(dataDir, 20);
      if (outbox.length > 0) {
        try {
          const rep = await client.report({
            events: outbox,
            fromHook: true,
            modelName,
            clientVersion: PLUGIN_VERSION,
          }, 2200);
          const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
          if (confirmed.size > 0) {
            pruneOutboxByTurnIds(dataDir, confirmed);
            subtractConfirmedPending(state, outbox, confirmed);
          }
          applyServerStateSnapshot(state, rep);
        } catch (repErr) {
          if (repErr instanceof SyncHttpError && repErr.authError) throw repErr;
          // fall through to authorize call
        }
      }

      const authRes = await client.authorize({
        modelName,
        clientTime: new Date(nowMs).toISOString(),
        hookVersion: PLUGIN_VERSION,
        offlinePending: state.localOfflinePending,
      }, 2500);
      applyServerStateSnapshot(state, authRes);
      serverAuthChecked = true;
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
    }
  } else if (state.lastSyncError && (!Number.isFinite(lastOkMs) || nowMs - lastOkMs > 60_000)) {
    isOffline = true;
  }

  // If server explicitly denied this model/bucket on fresh authorize, respect it immediately
  const decision = evaluateLocalDecision({
    config,
    state,
    modelName,
    nowMs,
    isOffline: serverAuthChecked ? false : isOffline,
  });

  // Update cachedDecision for fast PreToolUse enforcement
  state.cachedDecision = decision;
  saveState(dataDir, state);

  if (!decision.allowed) {
    appendHookLog(dataDir, `PreInvocation BLOCK [${decision.code}] conv=${payload.conversationId || ''} model=${modelName}`);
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

  // One-time debounced warning if operating inside offline grace period
  if (decision.inOfflineGrace && invocationNum === 0 && payload.conversationId) {
    const noticeKey = `${payload.conversationId}:offline_grace`;
    if (!state.debouncedNotices[noticeKey]) {
      const cutoff = nowMs - 7 * 86400_000;
      const pruned = {};
      for (const [k, v] of Object.entries(state.debouncedNotices || {})) {
        const ts = Date.parse(v);
        if (Number.isFinite(ts) && ts >= cutoff) pruned[k] = v;
      }
      pruned[noticeKey] = new Date(nowMs).toISOString();
      state.debouncedNotices = pruned;
      saveState(dataDir, state);
      const minsLeft = decision.graceRemainingMinutes ?? 0;
      const warnText = `⚠️ Family Quota Guard：当前无法连接家庭组同步服务，已进入离线宽限模式（约剩余 ${minsLeft} 分钟，超时将自动拦截）。`;
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: warnText,
              metadata: {
                user_markdown: warnText,
              },
            },
          },
        ],
      };
    }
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
  const decision = evaluateLocalDecision({
    config,
    state,
    modelName: payload.modelName || '',
    nowMs,
    isOffline,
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
      clientVersion: PLUGIN_VERSION,
    }, 1200);
    const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
    if (confirmed.size > 0) {
      pruneOutboxByTurnIds(dataDir, confirmed);
      subtractConfirmedPending(state, batch, confirmed);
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
        result = await handleSessionStart(dataDir);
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
