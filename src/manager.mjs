import {
  compareSemver,
  encodeJoinToken,
  decodeJoinToken,
  getCurrentPluginVersion,
  loadConfig,
  loadState,
  maskToken,
  normalizeWorkerUrl,
  pruneOutboxByTurnIds,
  readOutbox,
  resolveDataDir,
  saveConfig,
  saveState,
  summarizeConfigForModel,
} from './config.mjs';
import {
  computeBucketResetWindow,
  evaluateLocalDecision,
  getEffectiveNowMs,
  normalizeResetReleasePolicy,
  normalizeUpdatePolicy,
} from './policyEngine.mjs';
import { createSyncClient, SyncHttpError } from './syncClient.mjs';
import { applyHotUpdate, checkForUpdate, UPDATE_CHECK_INTERVAL_MS } from './updater.mjs';
import { collectAgyUsage, triggerBackgroundRefresh } from './usageCollector.mjs';

function subtractConfirmedPending(state, events, confirmedSet) {
  for (const evt of events) {
    if (!evt?.turnId || !confirmedSet.has(evt.turnId)) continue;
    const b = evt.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
    if (!state.localOfflinePending) {
      state.localOfflinePending = {
        gemini: { costUnits: 0, tokens: 0 },
        thirdParty: { costUnits: 0, tokens: 0 },
      };
    }
    const cur = state.localOfflinePending[b];
    cur.costUnits = Math.max(0, (cur.costUnits || 0) - (Number(evt.costUnits) || 0));
    cur.tokens = Math.max(0, (cur.tokens || 0) - (Number(evt.inputTokens || 0) + Number(evt.outputTokens || 0)));
  }
}

export function applyServerStateSnapshot(state, serverData) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const srvMs = serverData?.serverTime ? Date.parse(serverData.serverTime) : NaN;
  if (Number.isFinite(srvMs)) {
    state.serverClockOffsetMs = srvMs - nowMs;
  }
  const prevPool = state.cachedPoolState || {};
  const incomingPool = serverData.poolState || {};
  const reportedRollovers = Array.isArray(serverData.rollovers) ? serverData.rollovers : [];

  for (const b of ['gemini', 'thirdParty']) {
    const prev = prevPool[b];
    const incoming = incomingPool[b];
    const rolled =
      reportedRollovers.includes(b) ||
      Boolean(incoming?.lastRolloverAt && incoming.lastRolloverAt !== prev?.lastRolloverAt) ||
      Boolean(prev?.cycleResetTime && incoming && incoming.cycleResetTime !== prev.cycleResetTime);
    if (rolled) {
      if (!state.localOfflinePending) {
        state.localOfflinePending = {
          gemini: { costUnits: 0, tokens: 0 },
          thirdParty: { costUnits: 0, tokens: 0 },
        };
      }
      state.localOfflinePending[b] = { costUnits: 0, tokens: 0 };
      if (state.debouncedNotices && typeof state.debouncedNotices === 'object') {
        for (const k of Object.keys(state.debouncedNotices)) {
          if (k.startsWith('reset_notice:') && k.includes(`:${b}:`)) {
            delete state.debouncedNotices[k];
          }
        }
      }
    }
  }

  state.lastSuccessfulSyncAt = nowIso;
  state.lastSyncAttemptAt = nowIso;
  state.lastSyncError = null;
  state.authRevoked = false;

  if (serverData.policy) state.cachedPolicy = serverData.policy;
  if (serverData.poolState) state.cachedPoolState = serverData.poolState;
  if (serverData.memberState) state.cachedMemberState = serverData.memberState;
  if (serverData.decision) state.cachedDecision = serverData.decision;
  if (Array.isArray(serverData.members)) state.cachedMembers = serverData.members;
  if (Array.isArray(serverData.peers)) state.cachedPeers = serverData.peers;
  if (Array.isArray(serverData.contributions)) state.cachedContributions = serverData.contributions;
  if (Array.isArray(serverData.invites)) state.cachedInvites = serverData.invites;
  if (Array.isArray(serverData.anomalies)) state.cachedAnomalies = serverData.anomalies;
  if (Array.isArray(serverData.events)) state.cachedEvents = serverData.events;
  if (Array.isArray(serverData.history)) state.cachedHistory = serverData.history;
}

function buildMasterFiveHourView(localUsageSnapshot, poolState) {
  const out = {};
  for (const b of ['gemini', 'thirdParty']) {
    const localB = localUsageSnapshot?.[b];
    const localFrac = localB?.fiveHourRemainingFraction;
    const localRem = typeof localFrac === 'number' && Number.isFinite(localFrac)
      ? Math.max(0, Math.min(100, Math.round(localFrac * 100000) / 1000))
      : null;
    const localCandidate = localRem !== null
      ? {
          remainingPct: localRem,
          resetTime: localB?.fiveHourResetTime || null,
          capturedAt: localUsageSnapshot?.capturedAt || null,
          ts: localUsageSnapshot?.capturedAt ? Date.parse(localUsageSnapshot.capturedAt) : NaN,
        }
      : null;

    const srvB = poolState?.[b];
    const srvRemRaw = typeof srvB?.masterFiveHourRemainingPct === 'number'
      ? srvB.masterFiveHourRemainingPct
      : (typeof srvB?.fiveHourRemainingPct === 'number' ? srvB.fiveHourRemainingPct : null);
    const srvRem = srvRemRaw !== null && Number.isFinite(srvRemRaw)
      ? Math.max(0, Math.min(100, Math.round(srvRemRaw * 1000) / 1000))
      : null;
    const srvCaptured = srvB?.masterFiveHourSnapshotAt || srvB?.lastSnapshotAt || null;
    const srvCandidate = srvRem !== null
      ? {
          remainingPct: srvRem,
          resetTime: srvB?.masterFiveHourResetTime || srvB?.fiveHourResetTime || null,
          capturedAt: srvCaptured,
          ts: srvCaptured ? Date.parse(srvCaptured) : NaN,
        }
      : null;

    let chosen = null;
    if (localCandidate && srvCandidate) {
      if (Number.isFinite(srvCandidate.ts) && (!Number.isFinite(localCandidate.ts) || srvCandidate.ts > localCandidate.ts)) {
        chosen = srvCandidate;
      } else {
        chosen = localCandidate;
      }
    } else {
      chosen = localCandidate || srvCandidate;
    }

    const remainingPct = chosen ? chosen.remainingPct : null;
    const usedPct = remainingPct !== null
      ? Math.max(0, Math.min(100, Math.round((100 - remainingPct) * 1000) / 1000))
      : null;
    out[b] = {
      remainingPct,
      usedPct,
      resetTime: chosen?.resetTime || null,
      capturedAt: chosen?.capturedAt || null,
    };
  }
  return out;
}

function buildAllocationSummary(members = []) {
  const out = {};
  for (const b of ['gemini', 'thirdParty']) {
    let allocatedPct = 0;
    let effectiveAllocatedPct = 0;
    let unlimitedCount = 0;
    for (const m of members) {
      const base = m?.limits?.[b];
      const eff = m?.effectiveLimits && m.effectiveLimits[b] !== undefined ? m.effectiveLimits[b] : base;
      if (base === null || base === undefined || !Number.isFinite(Number(base))) {
        unlimitedCount += 1;
      } else {
        allocatedPct += Number(base);
      }
      if (eff !== null && eff !== undefined && Number.isFinite(Number(eff))) {
        effectiveAllocatedPct += Number(eff);
      }
    }
    allocatedPct = Math.round(allocatedPct * 100) / 100;
    effectiveAllocatedPct = Math.round(effectiveAllocatedPct * 100) / 100;
    out[b] = {
      allocatedPct,
      effectiveAllocatedPct,
      unallocatedPct: unlimitedCount > 0 ? null : Math.max(0, Math.round((100 - allocatedPct) * 100) / 100),
      overAllocatedPct: allocatedPct > 100 ? Math.round((allocatedPct - 100) * 100) / 100 : 0,
      unlimitedCount,
      memberCount: members.length,
    };
  }
  return out;
}

export class QuotaManager {
  constructor(dataDir = resolveDataDir(), { collectUsageFn = collectAgyUsage } = {}) {
    this.dataDir = dataDir;
    this.collectUsageFn = collectUsageFn;
    this.pollTimer = null;
    this.startupTimer = null;
    this._verifyTimer = null;
    this._fastVerifyCount = 0;
    this.pollBusy = false;
    this._syncInFlight = null;
    this._pullInFlight = null;
  }

  getLocalStatus() {
    const config = loadConfig(this.dataDir);
    const state = loadState(this.dataDir);
    const outboxCount = readOutbox(this.dataDir, 1000).length;
    const nowMs = Date.now();
    const isOffline = Boolean(state.lastSyncError) && (!state.lastSuccessfulSyncAt || nowMs - Date.parse(state.lastSuccessfulSyncAt) > 60_000);
    const currentVersion = getCurrentPluginVersion();
    const decision = evaluateLocalDecision({ config, state, nowMs, isOffline, pluginVersion: currentVersion });
    const policy = state.cachedPolicy
      ? {
          ...state.cachedPolicy,
          reserveFloorPct: { gemini: 0, thirdParty: 0 },
          resetReleasePolicy: normalizeResetReleasePolicy(state.cachedPolicy),
          updatePolicy: normalizeUpdatePolicy(state.cachedPolicy),
        }
      : null;
    const up = policy?.updatePolicy || normalizeUpdatePolicy(state.cachedPolicy);
    const updateEnforcement = {
      required: Boolean(
        config.role !== 'master' &&
        up.forceUpdate &&
        up.minRequiredVersion &&
        compareSemver(currentVersion, up.minRequiredVersion) < 0
      ),
      forceUpdate: Boolean(up.forceUpdate),
      minRequiredVersion: up.minRequiredVersion || null,
      currentVersion,
      updateMessage: up.updateMessage || '',
      pushedAt: up.pushedAt || null,
      pushedBy: up.pushedBy || null,
    };
    let poolState = null;
    if (state.cachedPoolState) {
      const effectiveNowMs = getEffectiveNowMs(state, nowMs);
      poolState = {};
      for (const b of ['gemini', 'thirdParty']) {
        const p = state.cachedPoolState[b];
        if (!p) continue;
        const win = computeBucketResetWindow(p, policy || {}, b, effectiveNowMs);
        const prevFree = p.freePool || {};
        const poolRemPct = typeof p.remainingPct === 'number' && Number.isFinite(p.remainingPct)
          ? p.remainingPct
          : null;
        const contributedTotalPct = Number(prevFree.contributedTotalPct || 0);
        const contributedUsedPct = Number(prevFree.contributedUsedPct || 0);
        const contributedRawRemainingPct = prevFree.contributedRawRemainingPct !== undefined
          ? Math.max(0, Number(prevFree.contributedRawRemainingPct || 0))
          : Math.max(0, Math.round((contributedTotalPct - contributedUsedPct) * 1000) / 1000);
        const contributedRemainingPct = poolRemPct === null
          ? contributedRawRemainingPct
          : Math.max(0, Math.min(contributedRawRemainingPct, Math.max(0, poolRemPct)));
        const contributedActive = (policy?.mode || 'shared_pool') === 'shared_pool' && contributedRemainingPct > 0;
        const resetWindowActive = win.freePoolActive;
        const combinedActive = resetWindowActive || contributedActive;
        const source = resetWindowActive
          ? (contributedActive ? 'both' : 'reset_window')
          : (contributedActive ? 'contributed' : 'none');
        const allocatedPct = win.inFreePoolWindow
          ? (typeof prevFree.allocatedPct === 'number' && prevFree.allocatedPct > 0
              ? prevFree.allocatedPct
              : win.freePoolRemainingPct)
          : 0;
        poolState[b] = {
          ...p,
          reserveFloorPct: 0,
          freePool: {
            ...prevFree,
            enabled: win.freePoolEnabled,
            active: combinedActive,
            resetWindowActive,
            contributedActive,
            source,
            hoursBeforeReset: win.freePoolHoursBeforeReset,
            msUntilReset: win.msUntilReset,
            allocatedPct,
            remainingPct: resetWindowActive ? win.freePoolRemainingPct : (contributedActive ? contributedRemainingPct : 0),
            usedPct: win.inFreePoolWindow ? (prevFree.usedPct || 0) : 0,
            contributedTotalPct,
            contributedUsedPct,
            contributedRemainingPct,
            contributedRawRemainingPct,
            includeReserveFloor: win.freePoolIncludeReserveFloor,
            allowZeroCapMembers: win.freePoolAllowZeroCapMembers,
            enteredAt: win.inFreePoolWindow ? (prevFree.enteredAt || null) : null,
          },
          resetNotice: {
            hoursBeforeReset: win.noticeHoursBeforeReset,
            active: win.noticeActive,
            msUntilReset: win.msUntilReset,
          },
        };
      }
    }
    return {
      pluginVersion: currentVersion,
      configured: config.role !== 'unconfigured' && Boolean(config.workerUrl && config.token),
      config: summarizeConfigForModel(config),
      policy,
      poolState,
      allocationSummary: config.role === 'master' ? buildAllocationSummary(state.cachedMembers || []) : null,
      masterFiveHour: config.role === 'master' ? buildMasterFiveHourView(state.usageSnapshot, poolState) : null,
      memberState: state.cachedMemberState,
      peers: state.cachedPeers || [],
      contributions: state.cachedContributions || [],
      updateEnforcement,
      decision,
      members: config.role === 'master' ? (state.cachedMembers || []) : [],
      invites: config.role === 'master' ? (state.cachedInvites || []).map((inv) => ({
        ...inv,
        joinToken: encodeJoinToken({
          workerUrl: config.workerUrl,
          familyId: config.familyId,
          inviteCode: inv.code,
          familyName: state.cachedPolicy?.familyName || '',
          geminiWeeklyLimitPct: inv.geminiWeeklyLimitPct,
          thirdPartyWeeklyLimitPct: inv.thirdPartyWeeklyLimitPct,
        }),
      })) : [],
      anomalies: config.role === 'master' ? (state.cachedAnomalies || []) : [],
      events: config.role === 'master' ? (state.cachedEvents || []) : [],
      history: config.role === 'master' ? (state.cachedHistory || []) : [],
      localUsageSnapshot: state.usageSnapshot,
      updateMeta: state.updateMeta || null,
      syncMeta: {
        lastSuccessfulSyncAt: state.lastSuccessfulSyncAt,
        lastSyncAttemptAt: state.lastSyncAttemptAt,
        lastSyncError: state.lastSyncError,
        lastUsageSnapshotAt: state.lastUsageSnapshotAt,
        authRevoked: Boolean(state.authRevoked),
        outboxCount,
        localOfflinePending: state.localOfflinePending,
      },
    };
  }

  getSafeSummaryForModel(fullStatus = this.getLocalStatus()) {
    return {
      pluginVersion: fullStatus.pluginVersion,
      configured: fullStatus.configured,
      role: fullStatus.config.role,
      familyId: fullStatus.config.familyId,
      familyName: fullStatus.policy?.familyName || null,
      displayName: fullStatus.config.displayName,
      workerUrl: fullStatus.config.workerUrl,
      tokenMasked: fullStatus.config.tokenMasked,
      mode: fullStatus.policy?.mode || null,
      reserveFloorPct: fullStatus.policy?.reserveFloorPct || null,
      offlinePolicy: fullStatus.policy?.offlinePolicy || null,
      resetReleasePolicy: fullStatus.policy?.resetReleasePolicy || null,
      updatePolicy: fullStatus.policy?.updatePolicy || null,
      updateEnforcement: fullStatus.updateEnforcement || null,
      peers: fullStatus.peers || [],
      recentContributions: (fullStatus.contributions || []).slice(0, 10),
      freePoolStatus: fullStatus.poolState
        ? {
            gemini: fullStatus.poolState.gemini?.freePool || null,
            thirdParty: fullStatus.poolState.thirdParty?.freePool || null,
          }
        : null,
      decision: fullStatus.decision,
      poolState: fullStatus.poolState,
      allocationSummary: fullStatus.config.role === 'master' ? fullStatus.allocationSummary : undefined,
      masterFiveHour: fullStatus.config.role === 'master' ? fullStatus.masterFiveHour : undefined,
      memberState: fullStatus.memberState,
      members: fullStatus.config.role === 'master' ? fullStatus.members : undefined,
      activeInvites: fullStatus.config.role === 'master'
        ? fullStatus.invites.filter((i) => i.active).map((i) => ({
            code: i.code,
            label: i.label,
            geminiWeeklyLimitPct: i.geminiWeeklyLimitPct,
            thirdPartyWeeklyLimitPct: i.thirdPartyWeeklyLimitPct,
            expiresAt: i.expiresAt,
            usedCount: i.usedCount,
            maxUses: i.maxUses,
          }))
        : undefined,
      anomaliesCount: fullStatus.anomalies?.length || 0,
      unresolvedAnomaliesCount: (fullStatus.anomalies || []).filter((a) => !a.resolvedAt).length,
      latestAnomalies: fullStatus.anomalies?.slice(0, 3),
      updateMeta: fullStatus.updateMeta || null,
      syncMeta: fullStatus.syncMeta,
      ...(fullStatus.lastSyncResult ? { lastSyncResult: fullStatus.lastSyncResult } : {}),
    };
  }

  async syncNow({ collectUsage = true, fromHook = false } = {}) {
    if (this._syncInFlight) {
      return this._syncInFlight;
    }
    this._syncInFlight = this._runSyncNow({ collectUsage, fromHook });
    try {
      return await this._syncInFlight;
    } finally {
      this._syncInFlight = null;
    }
  }

  async _runSyncNow({ collectUsage = true, fromHook = false } = {}) {
    const config = loadConfig(this.dataDir);
    let snapshot = null;
    let usageError = null;
    let usageCliMissing = false;
    let syncError = null;
    let rollovers = [];
    let rolloverDetails = [];

    if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
      if (collectUsage !== false) {
        try {
          snapshot = await this.collectUsageFn();
          const latest = loadState(this.dataDir);
          latest.usageSnapshot = snapshot;
          latest.lastUsageSnapshotAt = snapshot.capturedAt;
          saveState(this.dataDir, latest);
        } catch (err) {
          if (err?.code === 'AGY_CLI_NOT_FOUND') {
            usageCliMissing = true;
          } else {
            usageError = err.message;
          }
        }
      }
      return {
        ...this.getLocalStatus(),
        lastSyncResult: {
          ok: !usageError,
          usageCollected: Boolean(snapshot),
          usageCliMissing,
          usageError,
          syncError: null,
          rollovers,
          rolloverDetails,
          syncedAt: new Date().toISOString(),
        },
      };
    }

    const preState = loadState(this.dataDir);
    if (collectUsage !== false) {
      try {
        snapshot = await this.collectUsageFn();
      } catch (err) {
        if (
          err?.code === 'AGY_CLI_NOT_FOUND' &&
          config.role === 'member' &&
          (preState.cachedPolicy?.mode || 'shared_pool') === 'shared_pool'
        ) {
          usageCliMissing = true;
        } else {
          usageError = err.message;
        }
      }
    }

    const outbox = readOutbox(this.dataDir, 200);
    const client = createSyncClient(config);
    const attemptAt = new Date().toISOString();

    try {
      let rep = null;
      if (outbox.length > 0 || snapshot) {
        rep = await client.report({
          events: outbox,
          snapshot,
          fromHook,
          clientVersion: getCurrentPluginVersion(),
        }, 12000, { retries: 1 });

        if (Array.isArray(rep.rollovers)) rollovers = rep.rollovers;
        if (Array.isArray(rep.rolloverDetails)) rolloverDetails = rep.rolloverDetails;
      }

      const full = await client.getState(10000, { retries: 1 });

      const latest = loadState(this.dataDir);
      latest.lastSyncAttemptAt = attemptAt;
      if (snapshot) {
        latest.usageSnapshot = snapshot;
        latest.lastUsageSnapshotAt = snapshot.capturedAt;
      }
      if (rep) {
        const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
        if (confirmed.size > 0) {
          pruneOutboxByTurnIds(this.dataDir, confirmed);
          subtractConfirmedPending(latest, outbox, confirmed);
        }
        applyServerStateSnapshot(latest, rep);
      }
      applyServerStateSnapshot(latest, full);
      if (readOutbox(this.dataDir, 1).length === 0) {
        latest.localOfflinePending = {
          gemini: { costUnits: 0, tokens: 0 },
          thirdParty: { costUnits: 0, tokens: 0 },
        };
      }
      latest.cachedDecision = evaluateLocalDecision({
        config,
        state: latest,
        nowMs: Date.now(),
        isOffline: false,
        pluginVersion: getCurrentPluginVersion(),
      });
      saveState(this.dataDir, latest);
    } catch (err) {
      syncError = err.message;
      const latest = loadState(this.dataDir);
      latest.lastSyncAttemptAt = attemptAt;
      if (snapshot) {
        latest.usageSnapshot = snapshot;
        latest.lastUsageSnapshotAt = snapshot.capturedAt;
      }
      latest.lastSyncError = syncError;
      if (err instanceof SyncHttpError && err.authError) {
        latest.authRevoked = true;
      }
      saveState(this.dataDir, latest);
      if (err instanceof SyncHttpError && err.authError) {
        throw err;
      }
    }

    const outStatus = {
      ...this.getLocalStatus(),
      lastSyncResult: {
        ok: !syncError,
        usageCollected: Boolean(snapshot),
        usageCliMissing,
        usageError,
        syncError,
        rollovers,
        rolloverDetails,
        syncedAt: new Date().toISOString(),
      },
    };
    this._scheduleFastCalibration(outStatus);
    return outStatus;
  }

  async setupMaster({
    workerUrl,
    familyName = '我的家庭组',
    displayName = '母号管理员',
    mode = 'shared_pool',
    geminiReserveFloorPct = 0,
    thirdPartyReserveFloorPct = 0,
    offlineMode = 'grace_strict',
    graceMinutes = 10,
    bootstrapSecret = '',
  }) {
    const cleanUrl = normalizeWorkerUrl(workerUrl);
    const client = createSyncClient({ workerUrl: cleanUrl });

    let snapshot = null;
    try {
      snapshot = await collectAgyUsage({ timeoutMs: 20000 });
    } catch {
      snapshot = null;
    }

    const res = await client.initFamily(cleanUrl, {
      familyName,
      displayName,
      mode,
      reserveFloorPct: {
        gemini: 0,
        thirdParty: 0,
      },
      offlinePolicy: {
        mode: offlineMode,
        graceMinutes: Number(graceMinutes),
      },
      bootstrapSecret: bootstrapSecret || undefined,
      snapshot,
      clientVersion: getCurrentPluginVersion(),
    });

    const newConfig = {
      role: 'master',
      workerUrl: cleanUrl,
      familyId: res.familyId,
      memberId: res.masterMemberId,
      displayName,
      token: res.masterToken,
      configuredAt: new Date().toISOString(),
    };
    saveConfig(this.dataDir, newConfig);

    const state = loadState(this.dataDir);
    if (snapshot) {
      state.usageSnapshot = snapshot;
      state.lastUsageSnapshotAt = snapshot.capturedAt;
    }
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);

    return this.getLocalStatus();
  }

  async joinFamily({ joinToken, workerUrl, familyId, inviteCode, displayName = '家庭成员' }) {
    let resolved;
    if (joinToken) {
      resolved = decodeJoinToken(joinToken);
    } else {
      resolved = {
        workerUrl: normalizeWorkerUrl(workerUrl),
        familyId: String(familyId || '').trim(),
        inviteCode: String(inviteCode || '').trim().toUpperCase(),
      };
    }

    const client = createSyncClient({ workerUrl: resolved.workerUrl });
    const res = await client.joinFamily(resolved.workerUrl, resolved.familyId, {
      inviteCode: resolved.inviteCode,
      displayName,
      clientVersion: getCurrentPluginVersion(),
    });

    const newConfig = {
      role: 'member',
      workerUrl: resolved.workerUrl,
      familyId: res.familyId,
      memberId: res.memberId,
      displayName,
      token: res.memberToken,
      configuredAt: new Date().toISOString(),
    };
    saveConfig(this.dataDir, newConfig);

    const state = loadState(this.dataDir);
    state.authRevoked = false;
    state.localOfflinePending = {
      gemini: { costUnits: 0, tokens: 0 },
      thirdParty: { costUnits: 0, tokens: 0 },
    };
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);

    return this.getLocalStatus();
  }

  async createInvite({ label = '', geminiWeeklyLimitPct = 30, thirdPartyWeeklyLimitPct = 20, expiresHours = 168, maxUses = 1 }) {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    const res = await client.createInvite({
      label,
      geminiWeeklyLimitPct,
      thirdPartyWeeklyLimitPct,
      expiresHours,
      maxUses,
    });
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);

    const joinToken = encodeJoinToken({
      workerUrl: config.workerUrl,
      familyId: config.familyId,
      inviteCode: res.invite.code,
      familyName: state.cachedPolicy?.familyName || '',
      geminiWeeklyLimitPct: res.invite.geminiWeeklyLimitPct,
      thirdPartyWeeklyLimitPct: res.invite.thirdPartyWeeklyLimitPct,
    });

    return {
      invite: { ...res.invite, joinToken },
      status: this.getLocalStatus(),
    };
  }

  async revokeInvite(code) {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    const res = await client.revokeInvite(code);
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return this.getLocalStatus();
  }

  async removeInvite(code) {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    const res = await client.removeInvite(code);
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return {
      removed: res.removed,
      status: this.getLocalStatus(),
    };
  }

  async clearInactiveInvites() {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    const res = await client.clearInactiveInvites();
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return {
      removedCount: res.removedCount ?? 0,
      removedCodes: res.removedCodes || [],
      status: this.getLocalStatus(),
    };
  }

  async updateMember(memberId, patch) {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    if (patch?.remove) {
      const res = await client.removeMember(memberId);
      const state = loadState(this.dataDir);
      applyServerStateSnapshot(state, res.state);
      saveState(this.dataDir, state);
      return this.getLocalStatus();
    }
    const res = await client.updateMember(memberId, patch);
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return this.getLocalStatus();
  }

  async updatePolicy(patch) {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    const res = await client.updatePolicy(patch);
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return this.getLocalStatus();
  }

  async arbitrateUnattributed({ bucket, amountPct, memberIds, includeMaster, note } = {}) {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    const payload = { bucket };
    if (amountPct !== undefined && amountPct !== null && amountPct !== '') {
      payload.amountPct = amountPct;
    }
    if (Array.isArray(memberIds)) {
      payload.memberIds = memberIds;
    } else if (includeMaster !== undefined) {
      payload.includeMaster = Boolean(includeMaster);
    }
    if (note !== undefined && String(note).trim() !== '') {
      payload.note = String(note).trim().slice(0, 120);
    }
    const res = await client.arbitrate(payload);
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return {
      arbitration: res.arbitration,
      status: this.getLocalStatus(),
    };
  }

  async undoLastRollover({ bucket, rescaleToActual = true } = {}) {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    const res = await client.undoRollover({
      bucket,
      rescaleToActual: Boolean(rescaleToActual),
    });
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return {
      undo: res.undo,
      status: this.getLocalStatus(),
    };
  }

  async contributeQuota({ bucket, targetType, targetMemberId, amountPct, note } = {}) {
    const config = loadConfig(this.dataDir);
    if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
      throw new Error('请先在面板中创建或加入家庭组后再贡献或赠予额度。');
    }
    const client = createSyncClient(config);
    const payload = {
      bucket,
      targetType,
      amountPct,
    };
    if (targetType === 'member' && targetMemberId) {
      payload.targetMemberId = String(targetMemberId).trim();
    }
    if (note !== undefined && String(note).trim() !== '') {
      payload.note = String(note).trim().slice(0, 120);
    }
    const res = await client.contributeQuota(payload);
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return {
      contribution: res.contribution,
      status: this.getLocalStatus(),
    };
  }

  async pushUpdate({ minRequiredVersion, forceUpdate = true, updateMessage = '', useLatestRemote = false } = {}) {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    const payload = {
      forceUpdate: Boolean(forceUpdate),
      useLatestRemote: Boolean(useLatestRemote),
    };
    if (minRequiredVersion !== undefined && minRequiredVersion !== null && String(minRequiredVersion).trim() !== '') {
      payload.minRequiredVersion = String(minRequiredVersion).trim();
    }
    if (updateMessage !== undefined) {
      payload.updateMessage = String(updateMessage || '').trim().slice(0, 200);
    }
    const res = await client.pushUpdate(payload);
    const state = loadState(this.dataDir);
    applyServerStateSnapshot(state, res.state);
    saveState(this.dataDir, state);
    return {
      updatePolicy: res.updatePolicy,
      status: this.getLocalStatus(),
    };
  }

  async getAudit() {
    const config = loadConfig(this.dataDir);
    this._requireMaster(config);
    const client = createSyncClient(config);
    return client.getAudit();
  }

  async disconnect() {
    const config = loadConfig(this.dataDir);
    if (config.role !== 'unconfigured' && config.workerUrl && config.token) {
      try {
        const client = createSyncClient(config);
        await client.heartbeat({ status: 'disconnected', clientVersion: getCurrentPluginVersion() }, 2000);
      } catch {
        // non-fatal
      }
    }
    saveConfig(this.dataDir, {
      role: 'unconfigured',
      workerUrl: '',
      familyId: '',
      memberId: '',
      displayName: '',
      token: '',
      configuredAt: null,
    });
    const state = loadState(this.dataDir);
    state.cachedPolicy = null;
    state.cachedMemberState = null;
    state.cachedPoolState = null;
    state.cachedDecision = null;
    state.cachedMembers = null;
    state.cachedPeers = null;
    state.cachedContributions = null;
    state.cachedInvites = null;
    state.cachedAnomalies = null;
    state.cachedEvents = null;
    state.cachedHistory = null;
    state.authRevoked = false;
    state.lastSuccessfulSyncAt = null;
    state.lastSyncError = null;
    saveState(this.dataDir, state);
    return this.getLocalStatus();
  }

  async checkUpdate() {
    await checkForUpdate({ dataDir: this.dataDir });
    return this.getLocalStatus();
  }

  async applyUpdate({ force = false } = {}) {
    const result = await applyHotUpdate({ dataDir: this.dataDir, force: Boolean(force), triggerMcpReload: true });
    if (result?.updated) {
      const config = loadConfig(this.dataDir);
      if (config.role !== 'unconfigured' && config.workerUrl && config.token) {
        try {
          const client = createSyncClient(config);
          await client.heartbeat({ status: 'active', clientVersion: result.newVersion }, 3000);
          const fresh = await client.getState(4000);
          const state = loadState(this.dataDir);
          applyServerStateSnapshot(state, fresh);
          saveState(this.dataDir, state);
        } catch {
          // non-fatal; next PreInvocation or sync will report new version
        }
      }
    }
    const status = this.getLocalStatus();
    return { result, status };
  }

  async pullCloudState({ triggerAsyncCalibration = false, timeoutMs = 8000 } = {}) {
    if (this._pullInFlight) {
      return this._pullInFlight;
    }
    this._pullInFlight = this._runPullCloudState({ triggerAsyncCalibration, timeoutMs });
    try {
      return await this._pullInFlight;
    } finally {
      this._pullInFlight = null;
    }
  }

  async _runPullCloudState({ triggerAsyncCalibration = false, timeoutMs = 8000 } = {}) {
    const config = loadConfig(this.dataDir);
    if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
      return this.getLocalStatus();
    }
    const client = createSyncClient(config);
    const outbox = readOutbox(this.dataDir, 100);
    const attemptAt = new Date().toISOString();

    let authFailed = false;
    try {
      let rep = null;
      if (outbox.length > 0) {
        rep = await client.report({
          events: outbox,
          fromHook: false,
          clientVersion: getCurrentPluginVersion(),
        }, timeoutMs, { retries: 1 });
      }

      const full = (outbox.length === 0 || config.role === 'master')
        ? await client.getState(timeoutMs, { retries: 1 })
        : null;

      const latest = loadState(this.dataDir);
      latest.lastSyncAttemptAt = attemptAt;
      if (rep) {
        const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
        if (confirmed.size > 0) {
          pruneOutboxByTurnIds(this.dataDir, confirmed);
          subtractConfirmedPending(latest, outbox, confirmed);
        }
        applyServerStateSnapshot(latest, rep);
      }
      if (full) {
        applyServerStateSnapshot(latest, full);
      }
      if (readOutbox(this.dataDir, 1).length === 0) {
        latest.localOfflinePending = {
          gemini: { costUnits: 0, tokens: 0 },
          thirdParty: { costUnits: 0, tokens: 0 },
        };
      }
      latest.cachedDecision = evaluateLocalDecision({
        config,
        state: latest,
        nowMs: Date.now(),
        isOffline: false,
        pluginVersion: getCurrentPluginVersion(),
      });
      saveState(this.dataDir, latest);
    } catch (err) {
      const latest = loadState(this.dataDir);
      latest.lastSyncAttemptAt = attemptAt;
      latest.lastSyncError = err.message;
      if (err instanceof SyncHttpError && err.authError) {
        latest.authRevoked = true;
        authFailed = true;
      }
      saveState(this.dataDir, latest);
      if (authFailed) {
        throw err;
      }
    }

    if (triggerAsyncCalibration && !authFailed) {
      triggerBackgroundRefresh(this.dataDir, { minIntervalMs: 15_000 });
    }
    const status = this.getLocalStatus();
    if (!authFailed) {
      this._scheduleFastCalibration(status);
    }
    return status;
  }

  _scheduleFastCalibration(status) {
    if (this._verifyTimer) {
      clearTimeout(this._verifyTimer);
      this._verifyTimer = null;
    }
    if (!this.pollTimer || !status?.configured) {
      return;
    }
    const pool = status.poolState || {};
    const buckets = ['gemini', 'thirdParty'];
    const needsVerify = buckets.some((b) => Boolean(pool[b]?.needsVerificationSync));
    const awaitingPostReset = buckets.some((b) => {
      const p = pool[b];
      if (!p) return false;
      if (p.freePool?.awaitingPostResetRollover) return true;
      const msUntil = p.freePool?.msUntilReset;
      const resetMs = p.cycleResetTime ? Date.parse(p.cycleResetTime) : NaN;
      const lastSnapMs = p.lastSnapshotAt ? Date.parse(p.lastSnapshotAt) : NaN;
      return (
        typeof msUntil === 'number' &&
        msUntil <= 0 &&
        msUntil >= -120_000 &&
        Number.isFinite(resetMs) &&
        (!Number.isFinite(lastSnapMs) || lastSnapMs < resetMs)
      );
    });

    let delayMs = null;
    if (needsVerify) {
      if (this._fastVerifyCount < 3) {
        this._fastVerifyCount += 1;
        delayMs = 15_000;
      }
    } else if (awaitingPostReset) {
      if (this._fastVerifyCount < 3) {
        this._fastVerifyCount += 1;
        delayMs = 20_000;
      }
    } else {
      this._fastVerifyCount = 0;
      let soonestMs = null;
      for (const b of buckets) {
        const msUntil = pool[b]?.freePool?.msUntilReset;
        if (typeof msUntil === 'number' && msUntil > 0 && msUntil <= 180_000) {
          if (soonestMs === null || msUntil < soonestMs) {
            soonestMs = msUntil;
          }
        }
      }
      if (soonestMs !== null) {
        delayMs = Math.min(soonestMs + 10_000, 190_000);
      }
    }

    if (delayMs === null) return;
    this._verifyTimer = setTimeout(async () => {
      this._verifyTimer = null;
      if (this.pollBusy || !this.pollTimer) return;
      this.pollBusy = true;
      try {
        const config = loadConfig(this.dataDir);
        if (config.role !== 'unconfigured' && config.workerUrl && config.token) {
          await this.syncNow({ collectUsage: true });
        }
      } catch {
        // swallow background fast-verify errors
      } finally {
        this.pollBusy = false;
      }
    }, delayMs);
    if (typeof this._verifyTimer.unref === 'function') {
      this._verifyTimer.unref();
    }
  }

  startBackgroundPoller(intervalMs = 60_000, { syncOnStartup = true, startupDelayMs = 1200 } = {}) {
    if (syncOnStartup && !this.startupTimer) {
      this.startupTimer = setTimeout(async () => {
        this.startupTimer = null;
        if (this.pollBusy) return;
        this.pollBusy = true;
        try {
          const config = loadConfig(this.dataDir);
          if (config.role !== 'unconfigured' && config.workerUrl && config.token) {
            await this.pullCloudState({ triggerAsyncCalibration: false });
            await this.syncNow({ collectUsage: true });
          }
          const st = loadState(this.dataDir);
          const lastCheckMs = st.updateMeta?.checkedAt ? Date.parse(st.updateMeta.checkedAt) : 0;
          if (!Number.isFinite(lastCheckMs) || Date.now() - lastCheckMs >= UPDATE_CHECK_INTERVAL_MS) {
            await checkForUpdate({ dataDir: this.dataDir }).catch(() => {});
          }
        } catch {
          // swallow startup background errors
        } finally {
          this.pollBusy = false;
        }
      }, startupDelayMs);
      if (typeof this.startupTimer.unref === 'function') {
        this.startupTimer.unref();
      }
    }
    if (this.pollTimer) return;
    this.pollTimer = setInterval(async () => {
      if (this.pollBusy) return;
      this.pollBusy = true;
      try {
        const config = loadConfig(this.dataDir);
        if (config.role !== 'unconfigured' && config.workerUrl && config.token) {
          await this.syncNow({ collectUsage: true });
        }
        const st = loadState(this.dataDir);
        const lastCheckMs = st.updateMeta?.checkedAt ? Date.parse(st.updateMeta.checkedAt) : 0;
        if (!Number.isFinite(lastCheckMs) || Date.now() - lastCheckMs >= UPDATE_CHECK_INTERVAL_MS) {
          await checkForUpdate({ dataDir: this.dataDir }).catch(() => {});
        }
      } catch {
        // swallow background errors
      } finally {
        this.pollBusy = false;
      }
    }, intervalMs);
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref();
    }
  }

  stopBackgroundPoller() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this._verifyTimer) {
      clearTimeout(this._verifyTimer);
      this._verifyTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _requireMaster(config) {
    if (config.role !== 'master' || !config.workerUrl || !config.token) {
      throw new Error('仅母号管理员可执行此操作，请先在面板中完成母号初始化。');
    }
  }
}

export { maskToken };
