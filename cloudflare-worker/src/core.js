import {
  BUCKETS,
  BUCKET_LABELS,
  DEFAULT_RESET_RELEASE_POLICY,
  DEFAULT_UPDATE_POLICY,
  arbitrateUnattributedQuota,
  clampPct,
  classifyModelBucket,
  compareSemver,
  computeBucketResetWindow,
  contributeQuota,
  createEmptyBucketStats,
  createInitialFamilyState,
  evaluateMemberDecision,
  getContributedFreePoolStatus,
  getMemberEffectiveLimitPct,
  getMemberEffectiveUsedPct,
  isVersionOutdated,
  latchFreePoolWindow,
  normalizeBucket,
  normalizeResetReleasePolicy,
  normalizeSemver,
  normalizeUpdatePolicy,
  pushCapped,
  reconcileBucketSnapshot,
  roundPct,
  undoLastBonusRollover,
} from './attribution.js';

const STATE_KEY = 'family_state_v1';

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function errorResponse(message, status = 400, code = 'BAD_REQUEST') {
  return jsonResponse({ ok: false, error: message, code }, status);
}

function randomHex(byteCount = 32) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateId(prefix) {
  return `${prefix}_${randomHex(6)}`;
}

function generateInviteCode() {
  const raw = randomHex(5).toUpperCase();
  return `INV-${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function sanitizeLimit(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 100) / 100));
}

function sanitizeResetReleasePolicyPatch(currentPolicy, patch) {
  const base = normalizeResetReleasePolicy(currentPolicy);
  if (!patch || typeof patch !== 'object') return base;
  const clampHours = (val, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(48, Math.round(n * 100) / 100));
  };
  return {
    noticeHoursBeforeReset: clampHours(patch.noticeHoursBeforeReset, base.noticeHoursBeforeReset),
    freePoolEnabled: patch.freePoolEnabled === undefined ? base.freePoolEnabled : Boolean(patch.freePoolEnabled),
    freePoolHoursBeforeReset: clampHours(patch.freePoolHoursBeforeReset, base.freePoolHoursBeforeReset),
    freePoolIncludeReserveFloor: true,
    freePoolAllowZeroCapMembers: patch.freePoolAllowZeroCapMembers === undefined
      ? base.freePoolAllowZeroCapMembers
      : Boolean(patch.freePoolAllowZeroCapMembers),
  };
}

function sanitizeUpdatePolicyPatch(currentPolicy, patch, callerName, nowIso) {
  const base = normalizeUpdatePolicy(currentPolicy);
  if (!patch || typeof patch !== 'object') return { ok: true, value: base };
  let minRequiredVersion = base.minRequiredVersion;
  if (patch.minRequiredVersion !== undefined) {
    if (patch.minRequiredVersion === null || String(patch.minRequiredVersion).trim() === '') {
      minRequiredVersion = null;
    } else {
      const normalized = normalizeSemver(patch.minRequiredVersion);
      if (!normalized) {
        return { ok: false, error: 'minRequiredVersion 必须为有效的三段版本号（如 1.3.6）。', code: 'INVALID_VERSION' };
      }
      minRequiredVersion = normalized;
    }
  }
  const forceUpdate = patch.forceUpdate === undefined ? base.forceUpdate : Boolean(patch.forceUpdate);
  if (forceUpdate && !minRequiredVersion) {
    return { ok: false, error: '开启强制更新时必须指定最低版本号（如 1.3.6）。', code: 'MISSING_MIN_VERSION' };
  }
  const updateMessage = patch.updateMessage === undefined
    ? base.updateMessage
    : String(patch.updateMessage || '').trim().slice(0, 200);
  const changedPush =
    minRequiredVersion !== base.minRequiredVersion ||
    forceUpdate !== base.forceUpdate ||
    updateMessage !== base.updateMessage;
  return {
    ok: true,
    value: {
      minRequiredVersion,
      forceUpdate: Boolean(forceUpdate && minRequiredVersion),
      updateMessage,
      pushedAt: changedPush ? nowIso : base.pushedAt,
      pushedBy: changedPush ? (callerName || '母号管理员') : base.pushedBy,
    },
  };
}

function extractBearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return (request.headers.get('x-fqg-token') || '').trim();
}

function sanitizeMemberView(state, member, { forSelfCaller = false, callerVersion = null, env = {} } = {}) {
  const nowIso = new Date().toISOString();
  const effectiveVer = callerVersion || member.clientVersion || '0.0.0';
  const updatePolicy = normalizeUpdatePolicy(state.policy, env);
  const decision = evaluateMemberDecision(state, member, { nowIso, clientVersion: callerVersion, env });
  const updateRequired = member.role !== 'master' && isVersionOutdated(effectiveVer, updatePolicy);
  const applyLegacyShim = Boolean(
    forSelfCaller &&
    member.role !== 'master' &&
    updateRequired &&
    compareSemver(effectiveVer, '1.3.2') < 0
  );
  const displayName = applyLegacyShim
    ? `${member.displayName}（请先在面板一键热更新至 v${updatePolicy.minRequiredVersion}）`
    : member.displayName;
  const effGeminiLimit = getMemberEffectiveLimitPct(member, 'gemini');
  const effThirdPartyLimit = getMemberEffectiveLimitPct(member, 'thirdParty');

  return {
    memberId: member.memberId,
    displayName,
    role: member.role,
    paused: applyLegacyShim ? true : Boolean(member.paused),
    ...(applyLegacyShim ? { legacyForceUpdateShim: true } : {}),
    updateRequired,
    minRequiredVersion: updatePolicy.minRequiredVersion,
    note: member.note || '',
    joinedAt: member.joinedAt,
    lastSeenAt: member.lastSeenAt,
    lastHookAt: member.lastHookAt,
    clientVersion: member.clientVersion || null,
    status: member.status || 'active',
    limits: {
      gemini: member.limits?.gemini ?? null,
      thirdParty: member.limits?.thirdParty ?? null,
    },
    effectiveLimits: {
      gemini: effGeminiLimit,
      thirdParty: effThirdPartyLimit,
    },
    usage: {
      gemini: {
        usedPct: decision.buckets.gemini.usedPct,
        personalUsedPct: decision.buckets.gemini.personalUsedPct,
        remainingPersonalPct: decision.buckets.gemini.remainingPersonalPct,
        attributedUsedPct: roundPct(member.buckets?.gemini?.attributedUsedPct || 0),
        arbitratedUsedPct: roundPct(member.buckets?.gemini?.arbitratedUsedPct || 0),
        freePoolUsedPct: roundPct(member.buckets?.gemini?.freePoolUsedPct || 0),
        contributedToFreePoolPct: roundPct(member.buckets?.gemini?.contributedToFreePoolPct || 0),
        giftedOutPct: roundPct(member.buckets?.gemini?.giftedOutPct || 0),
        giftedInPct: roundPct(member.buckets?.gemini?.giftedInPct || 0),
        freePoolActive: Boolean(decision.buckets.gemini.freePoolActive),
        freePoolSource: decision.buckets.gemini.freePoolSource || 'none',
        pendingCostUnits: Math.round(member.buckets?.gemini?.pendingCostUnits || 0),
        ownRemainingPct: typeof member.buckets?.gemini?.ownRemainingFraction === 'number'
          ? roundPct(member.buckets.gemini.ownRemainingFraction * 100)
          : null,
        tokens: member.buckets?.gemini?.tokens || { input: 0, cacheRead: 0, output: 0, totalCostUnits: 0, turns: 0 },
        lastReportedAt: member.buckets?.gemini?.lastReportedAt || null,
        blocked: decision.buckets.gemini.blocked,
        code: decision.buckets.gemini.code,
        reason: decision.buckets.gemini.reason,
      },
      thirdParty: {
        usedPct: decision.buckets.thirdParty.usedPct,
        personalUsedPct: decision.buckets.thirdParty.personalUsedPct,
        remainingPersonalPct: decision.buckets.thirdParty.remainingPersonalPct,
        attributedUsedPct: roundPct(member.buckets?.thirdParty?.attributedUsedPct || 0),
        arbitratedUsedPct: roundPct(member.buckets?.thirdParty?.arbitratedUsedPct || 0),
        freePoolUsedPct: roundPct(member.buckets?.thirdParty?.freePoolUsedPct || 0),
        contributedToFreePoolPct: roundPct(member.buckets?.thirdParty?.contributedToFreePoolPct || 0),
        giftedOutPct: roundPct(member.buckets?.thirdParty?.giftedOutPct || 0),
        giftedInPct: roundPct(member.buckets?.thirdParty?.giftedInPct || 0),
        freePoolActive: Boolean(decision.buckets.thirdParty.freePoolActive),
        freePoolSource: decision.buckets.thirdParty.freePoolSource || 'none',
        pendingCostUnits: Math.round(member.buckets?.thirdParty?.pendingCostUnits || 0),
        ownRemainingPct: typeof member.buckets?.thirdParty?.ownRemainingFraction === 'number'
          ? roundPct(member.buckets.thirdParty.ownRemainingFraction * 100)
          : null,
        tokens: member.buckets?.thirdParty?.tokens || { input: 0, cacheRead: 0, output: 0, totalCostUnits: 0, turns: 0 },
        lastReportedAt: member.buckets?.thirdParty?.lastReportedAt || null,
        blocked: decision.buckets.thirdParty.blocked,
        code: decision.buckets.thirdParty.code,
        reason: decision.buckets.thirdParty.reason,
      },
    },
    blockedBuckets: decision.blockedBuckets,
  };
}

function isInviteActive(inv, nowMs = Date.now()) {
  if (!inv || typeof inv !== 'object') return false;
  return !inv.revoked && inv.usedCount < inv.maxUses && (!inv.expiresAt || Date.parse(inv.expiresAt) > nowMs);
}

function getInviteStatus(inv, nowMs = Date.now()) {
  if (!inv || typeof inv !== 'object') return 'expired';
  if (inv.revoked) return 'revoked';
  if (inv.usedCount >= inv.maxUses) return 'exhausted';
  if (inv.expiresAt && Date.parse(inv.expiresAt) <= nowMs) return 'expired';
  return 'active';
}

function buildPoolView(state, nowMs = Date.now()) {
  const out = {};
  for (const b of BUCKETS) {
    const p = state.pool[b];
    const win = computeBucketResetWindow(p, state.policy, b, nowMs);
    const contrib = getContributedFreePoolStatus(state, b);
    const latchedForCycle = Boolean(p.cycleResetTime && p.freePoolCycleResetTime === p.cycleResetTime);
    const allocatedPct = win.inFreePoolWindow
      ? (latchedForCycle && typeof p.freePoolSnapshotRemainingPct === 'number'
          ? p.freePoolSnapshotRemainingPct
          : win.freePoolRemainingPct)
      : 0;
    const freeUsedPct = latchedForCycle ? roundPct(p.freePoolUsedPct || 0) : 0;
    const combinedActive = win.freePoolActive || contrib.active;
    const source = win.freePoolActive
      ? (contrib.active ? 'both' : 'reset_window')
      : (contrib.active ? 'contributed' : 'none');
    const combinedRemainingPct = win.freePoolActive
      ? win.freePoolRemainingPct
      : (contrib.active ? contrib.remainingPct : 0);

    const membersSum = roundPct(
      Object.values(state.members || {}).reduce(
        (sum, m) => sum + Number(m?.buckets?.[b]?.attributedUsedPct || 0),
        0
      )
    );
    const accountedUsedPct = roundPct(membersSum + Number(p.unattributedUsedPct || 0));
    const poolUsedPct = typeof p.remainingFraction === 'number' ? clampPct((1 - p.remainingFraction) * 100) : null;
    const cycleStartFrac = typeof p.cycleStartRemainingFraction === 'number' && Number.isFinite(p.cycleStartRemainingFraction)
      ? p.cycleStartRemainingFraction
      : 1;
    const cycleUsedPct = typeof p.remainingFraction === 'number'
      ? clampPct((cycleStartFrac - p.remainingFraction) * 100)
      : null;

    out[b] = {
      remainingPct: typeof p.remainingFraction === 'number' ? roundPct(p.remainingFraction * 100) : null,
      usedPct: poolUsedPct,
      cycleUsedPct,
      accountedUsedPct,
      calibrationGapPct: poolUsedPct !== null ? roundPct(poolUsedPct - accountedUsedPct) : 0,
      pendingUpward: p.pendingUpward
        ? {
            remainingPct: roundPct(p.pendingUpward.remainingFraction * 100),
            firstSeenAt: p.pendingUpward.firstSeenAt,
            count: p.pendingUpward.count || 1,
          }
        : null,
      needsVerificationSync: Boolean(p.pendingUpward),
      fiveHourRemainingPct: typeof p.fiveHourRemainingFraction === 'number' ? roundPct(p.fiveHourRemainingFraction * 100) : null,
      fiveHourResetTime: p.fiveHourResetTime || null,
      masterFiveHourRemainingPct: typeof p.masterFiveHourRemainingFraction === 'number'
        ? roundPct(p.masterFiveHourRemainingFraction * 100)
        : (typeof p.fiveHourRemainingFraction === 'number' ? roundPct(p.fiveHourRemainingFraction * 100) : null),
      masterFiveHourResetTime: p.masterFiveHourResetTime || p.fiveHourResetTime || null,
      masterFiveHourSnapshotAt: p.masterFiveHourSnapshotAt || p.lastSnapshotAt || null,
      cycleResetTime: p.cycleResetTime || null,
      cycleStartRemainingPct: roundPct(cycleStartFrac * 100),
      lastCalibratedAt: p.lastCalibratedAt || p.lastSnapshotAt || null,
      lastCalibrationDeltaPct: roundPct(p.lastCalibrationDeltaPct || 0),
      lastRolloverAt: p.lastRolloverAt || null,
      lastRolloverReason: p.lastRolloverReason || null,
      lastSnapshotAt: p.lastSnapshotAt || null,
      lastSnapshotBy: p.lastSnapshotBy || null,
      pctPerCostUnit: p.pctPerCostUnit,
      calibratedSamples: p.calibratedSamples || 0,
      unattributedUsedPct: roundPct(p.unattributedUsedPct || 0),
      reserveFloorPct: 0,
      freePool: {
        enabled: win.freePoolEnabled,
        active: combinedActive,
        resetWindowActive: win.freePoolActive,
        contributedActive: contrib.active,
        source,
        hoursBeforeReset: win.freePoolHoursBeforeReset,
        msUntilReset: win.msUntilReset,
        allocatedPct,
        remainingPct: combinedRemainingPct,
        usedPct: freeUsedPct,
        contributedTotalPct: contrib.totalPct,
        contributedUsedPct: contrib.usedPct,
        contributedRemainingPct: contrib.remainingPct,
        contributedRawRemainingPct: contrib.rawRemainingPct,
        includeReserveFloor: win.freePoolIncludeReserveFloor,
        allowZeroCapMembers: win.freePoolAllowZeroCapMembers,
        enteredAt: latchedForCycle ? (p.freePoolEnteredAt || null) : null,
      },
      resetNotice: {
        hoursBeforeReset: win.noticeHoursBeforeReset,
        active: win.noticeActive,
        msUntilReset: win.msUntilReset,
      },
    };
  }
  return out;
}

function buildPeersView(state, caller, env = {}) {
  const nowIso = new Date().toISOString();
  return Object.values(state.members || {}).map((m) => {
    const decision = evaluateMemberDecision(state, m, { nowIso, env });
    return {
      memberId: m.memberId,
      displayName: m.displayName,
      role: m.role,
      paused: Boolean(m.paused),
      limits: {
        gemini: m.limits?.gemini ?? null,
        thirdParty: m.limits?.thirdParty ?? null,
      },
      effectiveLimits: {
        gemini: getMemberEffectiveLimitPct(m, 'gemini'),
        thirdParty: getMemberEffectiveLimitPct(m, 'thirdParty'),
      },
      remainingPersonalPct: {
        gemini: decision.buckets.gemini.remainingPersonalPct,
        thirdParty: decision.buckets.thirdParty.remainingPersonalPct,
      },
      isSelf: m.memberId === caller.memberId,
    };
  });
}

function buildScopedStateResponse(state, caller, { callerVersion = null, env = {} } = {}) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const isMaster = caller.role === 'master';
  const poolState = buildPoolView(state, nowMs);
  const selfView = sanitizeMemberView(state, caller, { forSelfCaller: true, callerVersion, env });
  const decision = evaluateMemberDecision(state, caller, {
    nowIso,
    clientVersion: callerVersion,
    env,
  });

  const base = {
    familyId: state.familyId,
    serverTime: nowIso,
    policy: {
      ...state.policy,
      resetReleasePolicy: normalizeResetReleasePolicy(state.policy),
      updatePolicy: normalizeUpdatePolicy(state.policy, env),
    },
    poolState,
    memberState: selfView,
    decision,
    peers: buildPeersView(state, caller, env),
    contributions: (state.contributions || []).slice(0, 20),
    role: caller.role,
  };

  if (!isMaster) {
    return base;
  }

  const members = Object.values(state.members).map((m) =>
    sanitizeMemberView(state, m, { forSelfCaller: false, env })
  );
  const invites = Object.values(state.invites || {}).map((inv) => ({
    code: inv.code,
    label: inv.label,
    geminiWeeklyLimitPct: inv.limits.gemini,
    thirdPartyWeeklyLimitPct: inv.limits.thirdParty,
    maxUses: inv.maxUses,
    usedCount: inv.usedCount,
    expiresAt: inv.expiresAt,
    createdAt: inv.createdAt,
    revoked: Boolean(inv.revoked),
    status: getInviteStatus(inv, nowMs),
    active: isInviteActive(inv, nowMs),
  }));

  return {
    ...base,
    members,
    invites,
    anomalies: state.anomalies || [],
    events: (state.events || []).slice(0, 30),
    history: state.history || [],
  };
}

function normalizeSnapshotInput(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;

  const snapCapturedAt = typeof snapshot.capturedAt === 'string' && snapshot.capturedAt.trim()
    ? snapshot.capturedAt.trim()
    : null;

  // Accept already-normalized shape: { gemini: { weeklyRemainingFraction, ... }, thirdParty: { ... } }
  if (snapshot.gemini || snapshot.thirdParty) {
    const out = {};
    for (const b of BUCKETS) {
      if (snapshot[b] && typeof snapshot[b] === 'object') {
        out[b] = {
          ...snapshot[b],
          ...(snapCapturedAt && !snapshot[b].capturedAt ? { capturedAt: snapCapturedAt } : {}),
        };
      }
    }
    if (snapCapturedAt) out.capturedAt = snapCapturedAt;
    return out;
  }

  // Also accept raw `agy usage --json` shape directly
  const groups = snapshot?.command?.data?.groups || snapshot?.groups;
  if (!Array.isArray(groups)) return null;

  const resolveRem = (bucket) => {
    if (typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)) {
      return bucket.remaining_fraction;
    }
    if (bucket.remaining_fraction === undefined && typeof bucket.reset_time === 'string' && bucket.reset_time.trim() !== '') {
      return 0;
    }
    return bucket.remaining_fraction;
  };

  const out = {};
  for (const g of groups) {
    for (const bucket of g.buckets || []) {
      const id = String(bucket.id || '').toLowerCase();
      if (id === 'gemini-weekly') {
        out.gemini = { ...(out.gemini || {}), weeklyRemainingFraction: resolveRem(bucket), weeklyResetTime: bucket.reset_time || null };
      } else if (id === 'gemini-5h') {
        out.gemini = { ...(out.gemini || {}), fiveHourRemainingFraction: resolveRem(bucket), fiveHourResetTime: bucket.reset_time || null };
      } else if (id === '3p-weekly') {
        out.thirdParty = { ...(out.thirdParty || {}), weeklyRemainingFraction: resolveRem(bucket), weeklyResetTime: bucket.reset_time || null };
      } else if (id === '3p-5h') {
        out.thirdParty = { ...(out.thirdParty || {}), fiveHourRemainingFraction: resolveRem(bucket), fiveHourResetTime: bucket.reset_time || null };
      }
    }
  }
  if (snapCapturedAt) out.capturedAt = snapCapturedAt;
  return out;
}

function pruneStateForStorage(state) {
  if (Array.isArray(state.contributions) && state.contributions.length > 50) {
    state.contributions.length = 50;
  }
  if (Array.isArray(state.anomalies) && state.anomalies.length > 50) {
    state.anomalies.length = 50;
  }
  if (Array.isArray(state.events) && state.events.length > 100) {
    state.events.length = 100;
  }
  if (Array.isArray(state.history) && state.history.length > 12) {
    state.history.length = 12;
  }
  if (Array.isArray(state.seenTurnIds) && state.seenTurnIds.length > 500) {
    state.seenTurnIds = state.seenTurnIds.slice(-500);
  }
  if (state.invites && typeof state.invites === 'object') {
    const nowMs = Date.now();
    const sevenDaysMs = 7 * 86400_000;
    const active = [];
    const inactive = [];
    for (const [code, inv] of Object.entries(state.invites)) {
      if (!inv || typeof inv !== 'object') continue;
      const expMs = inv.expiresAt ? Date.parse(inv.expiresAt) : NaN;
      const createdMs = inv.createdAt ? Date.parse(inv.createdAt) : 0;
      const isExpired = Number.isFinite(expMs) && expMs <= nowMs;
      const isActive = !inv.revoked && inv.usedCount < inv.maxUses && !isExpired;
      if (isActive) {
        active.push([code, inv, createdMs]);
      } else {
        const refMs = Number.isFinite(expMs) && isExpired ? Math.min(expMs, nowMs) : createdMs;
        if (nowMs - refMs <= sevenDaysMs) {
          inactive.push([code, inv, createdMs]);
        }
      }
    }
    const maxInactive = Math.max(0, 30 - active.length);
    inactive.sort((a, b) => (b[2] || 0) - (a[2] || 0));
    const kept = [...active, ...inactive.slice(0, maxInactive)];
    const prunedInvites = {};
    for (const [code, inv] of kept) {
      prunedInvites[code] = inv;
    }
    state.invites = prunedInvites;
  }
}

export class FamilyGroupController {
  constructor(storage, env = {}) {
    this.storage = storage;
    this.env = env;
  }

  async loadState() {
    const state = (await this.storage.get(STATE_KEY)) || null;
    if (state?.policy) {
      // v1.3.3: migrate stored policies to zero reserve floor (100% real quota allocation).
      state.policy.reserveFloorPct = { gemini: 0, thirdParty: 0 };
    }
    return state;
  }

  async saveState(state) {
    pruneStateForStorage(state);
    state.updatedAt = new Date().toISOString();
    await this.storage.put(STATE_KEY, state);
  }

  async authenticate(request, state) {
    if (!state) return { error: errorResponse('家庭组尚未初始化。', 404, 'FAMILY_NOT_FOUND') };
    const token = extractBearerToken(request);
    if (!token) return { error: errorResponse('缺少认证令牌。', 401, 'UNAUTHORIZED') };
    const tokenHash = await sha256Hex(token);
    for (const member of Object.values(state.members || {})) {
      if (member.tokenHash && timingSafeEqualHex(member.tokenHash, tokenHash)) {
        return { member };
      }
    }
    return { error: errorResponse('认证令牌无效或成员已被移除。', 401, 'MEMBER_REVOKED') };
  }

  async readJson(request) {
    try {
      return await request.json();
    } catch {
      return {};
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'GET' && pathname === '/healthz') {
      return jsonResponse({ ok: true, service: 'family-quota-guard-sync', version: '1.3.6' });
    }

    // POST /api/families/init
    if (method === 'POST' && pathname === '/api/families/init') {
      return this.handleInit(request);
    }

    const match = pathname.match(/^\/api\/families\/([^/]+)(?:\/(.*))?$/);
    if (!match) {
      return errorResponse(`未知接口: ${method} ${pathname}`, 404, 'NOT_FOUND');
    }

    const familyId = decodeURIComponent(match[1]);
    const subPath = match[2] || '';

    if (method === 'POST' && subPath === 'join') {
      return this.handleJoin(request, familyId);
    }

    const state = await this.loadState();
    if (!state) {
      return errorResponse('未找到该家庭组，请检查 familyId 或先由母号初始化。', 404, 'FAMILY_NOT_FOUND');
    }
    if (state.familyId !== familyId) {
      return errorResponse('家庭组 ID 不匹配。', 400, 'FAMILY_ID_MISMATCH');
    }

    const auth = await this.authenticate(request, state);
    if (auth.error) return auth.error;
    const caller = auth.member;
    const headerVer = (request.headers.get('x-fqg-client-version') || '').trim().slice(0, 32);

    if (method === 'GET' && subPath === 'state') {
      const nowIso = new Date().toISOString();
      const nowMs = Date.parse(nowIso) || Date.now();
      let dirty = false;
      if (headerVer && headerVer !== caller.clientVersion) {
        caller.clientVersion = headerVer;
        dirty = true;
      }
      for (const b of BUCKETS) {
        if (latchFreePoolWindow(state, b, nowIso)) {
          dirty = true;
        }
      }
      const lastSeenMs = caller.lastSeenAt ? Date.parse(caller.lastSeenAt) : NaN;
      if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs > 60_000) {
        caller.lastSeenAt = nowIso;
        dirty = true;
      }
      if (dirty) {
        await this.saveState(state);
      }
      return jsonResponse({
        ok: true,
        ...buildScopedStateResponse(state, caller, {
          callerVersion: headerVer || caller.clientVersion,
          env: this.env,
        }),
      });
    }
    if (method === 'POST' && subPath === 'authorize') {
      return this.handleAuthorize(request, state, caller, headerVer);
    }
    if (method === 'POST' && subPath === 'report') {
      return this.handleReport(request, state, caller, headerVer);
    }
    if (method === 'POST' && subPath === 'heartbeat') {
      return this.handleHeartbeat(request, state, caller, headerVer);
    }
    if (method === 'POST' && subPath === 'contribute') {
      return this.handleContribute(request, state, caller, headerVer);
    }
    if (method === 'GET' && subPath === 'updates/latest') {
      return this.handleUpdateLatest(state);
    }
    if (method === 'GET' && subPath === 'updates/archive') {
      return this.handleUpdateArchive(request);
    }

    // Master-only endpoints
    if (caller.role !== 'master') {
      return errorResponse('仅母号可执行此管理操作。', 403, 'MASTER_ONLY');
    }

    if (method === 'POST' && subPath === 'updates/push') {
      return this.handlePushUpdate(request, state, caller);
    }

    if (method === 'POST' && subPath === 'invites') {
      return this.handleCreateInvite(request, state, caller);
    }
    if (method === 'DELETE' && subPath === 'invites') {
      return this.handleClearInactiveInvites(state, caller);
    }
    const inviteMatch = subPath.match(/^invites\/([^/]+)$/);
    if (method === 'DELETE' && inviteMatch) {
      return this.handleRevokeInvite(request, state, decodeURIComponent(inviteMatch[1]), caller);
    }

    const memberMatch = subPath.match(/^members\/([^/]+)$/);
    if (method === 'PATCH' && memberMatch) {
      return this.handleUpdateMember(request, state, decodeURIComponent(memberMatch[1]), caller);
    }
    if (method === 'DELETE' && memberMatch) {
      return this.handleDeleteMember(state, decodeURIComponent(memberMatch[1]), caller);
    }

    if (method === 'PATCH' && subPath === 'policy') {
      return this.handleUpdatePolicy(request, state, caller);
    }
    if (method === 'POST' && subPath === 'arbitrate') {
      return this.handleArbitrate(request, state, caller);
    }
    if (method === 'POST' && subPath === 'rollover/undo') {
      return this.handleUndoRollover(request, state, caller);
    }
    if (method === 'GET' && subPath === 'audit') {
      return jsonResponse({
        ok: true,
        anomalies: state.anomalies || [],
        events: state.events || [],
        history: state.history || [],
      });
    }

    return errorResponse(`未知接口: ${method} ${pathname}`, 404, 'NOT_FOUND');
  }

  async handleInit(request) {
    const body = await this.readJson(request);
    const bootstrapSecret = this.env?.BOOTSTRAP_SECRET;
    if (bootstrapSecret) {
      const provided = body.bootstrapSecret || request.headers.get('x-bootstrap-secret') || '';
      if (!provided || !(await sha256Hex(provided).then(async (h) => timingSafeEqualHex(h, await sha256Hex(bootstrapSecret))))) {
        return errorResponse('BOOTSTRAP_SECRET 验证失败。', 403, 'INVALID_BOOTSTRAP_SECRET');
      }
    }

    const existing = await this.loadState();
    if (existing) {
      return errorResponse('该家庭组已存在，禁止重复初始化。', 409, 'FAMILY_ALREADY_EXISTS');
    }

    const nowIso = new Date().toISOString();
    const familyId = String(body.familyId || generateId('fam')).trim();
    const familyName = String(body.familyName || '我的家庭组').trim().slice(0, 60);
    const masterName = String(body.displayName || '母号管理员').trim().slice(0, 60);

    const state = createInitialFamilyState({ familyId, familyName, nowIso });
    if (body.mode === 'individual' || body.mode === 'shared_pool') {
      state.policy.mode = body.mode;
    }
    // v1.3.3: reserve floor removed; 100% real quota is allocatable (ignore legacy body.reserveFloorPct).
    state.policy.reserveFloorPct = { gemini: 0, thirdParty: 0 };
    if (body.offlinePolicy && typeof body.offlinePolicy === 'object') {
      if (['grace_strict', 'strict', 'cache_only'].includes(body.offlinePolicy.mode)) {
        state.policy.offlinePolicy.mode = body.offlinePolicy.mode;
      }
      if (body.offlinePolicy.graceMinutes !== undefined) {
        state.policy.offlinePolicy.graceMinutes = Math.max(0, Math.min(1440, Number(body.offlinePolicy.graceMinutes) || 0));
      }
    }
    if (body.resetReleasePolicy && typeof body.resetReleasePolicy === 'object') {
      state.policy.resetReleasePolicy = sanitizeResetReleasePolicyPatch(state.policy, body.resetReleasePolicy);
    }

    const masterMemberId = generateId('mem');
    const masterToken = randomHex(32);
    const masterTokenHash = await sha256Hex(masterToken);

    state.members[masterMemberId] = {
      memberId: masterMemberId,
      displayName: masterName,
      role: 'master',
      tokenHash: masterTokenHash,
      paused: false,
      note: '家庭组母号',
      limits: { gemini: null, thirdParty: null },
      buckets: {
        gemini: createEmptyBucketStats(),
        thirdParty: createEmptyBucketStats(),
      },
      joinedAt: nowIso,
      lastSeenAt: nowIso,
      lastHookAt: null,
      clientVersion: body.clientVersion || '1.0.0',
      status: 'active',
    };

    const normSnap = normalizeSnapshotInput(body.snapshot);
    if (normSnap) {
      for (const b of BUCKETS) {
        if (normSnap[b]) {
          reconcileBucketSnapshot(state, state.members[masterMemberId], b, normSnap[b], nowIso);
        }
      }
    }

    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'family_created',
        memberId: masterMemberId,
        message: `母号「${masterName}」创建了家庭组「${familyName}」（模式：${state.policy.mode === 'shared_pool' ? '共享周额度池' : '独立额度'}）。`,
        timestamp: nowIso,
      },
      100
    );

    await this.saveState(state);

    return jsonResponse(
      {
        ok: true,
        familyId,
        masterMemberId,
        masterToken,
        state: buildScopedStateResponse(state, state.members[masterMemberId], {
          callerVersion: state.members[masterMemberId].clientVersion,
          env: this.env,
        }),
      },
      201
    );
  }

  async handleJoin(request, familyId) {
    const state = await this.loadState();
    if (!state || state.familyId !== familyId) {
      return errorResponse('未找到该家庭组，请核对 familyId。', 404, 'FAMILY_NOT_FOUND');
    }

    const body = await this.readJson(request);
    const inviteCode = String(body.inviteCode || '').trim().toUpperCase();
    const displayName = String(body.displayName || '').trim().slice(0, 60) || '家庭成员';

    if (!inviteCode) {
      return errorResponse('请输入邀请码。', 400, 'INVITE_REQUIRED');
    }

    const invite = state.invites?.[inviteCode];
    if (!invite) {
      return errorResponse('邀请码无效。', 404, 'INVITE_INVALID');
    }
    if (invite.revoked) {
      return errorResponse('该邀请码已被母号吊销。', 403, 'INVITE_REVOKED');
    }
    if (invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now()) {
      return errorResponse('该邀请码已过期，请联系母号重新生成。', 403, 'INVITE_EXPIRED');
    }
    if (invite.usedCount >= invite.maxUses) {
      return errorResponse('该邀请码已达到最大使用次数。', 403, 'INVITE_EXHAUSTED');
    }

    const nowIso = new Date().toISOString();
    const memberId = generateId('mem');
    const memberToken = randomHex(32);
    const memberTokenHash = await sha256Hex(memberToken);

    state.members[memberId] = {
      memberId,
      displayName,
      role: 'member',
      tokenHash: memberTokenHash,
      paused: false,
      note: invite.label || '',
      limits: {
        gemini: invite.limits.gemini,
        thirdParty: invite.limits.thirdParty,
      },
      buckets: {
        gemini: createEmptyBucketStats(),
        thirdParty: createEmptyBucketStats(),
      },
      joinedAt: nowIso,
      lastSeenAt: nowIso,
      lastHookAt: null,
      clientVersion: body.clientVersion || '1.0.0',
      status: 'active',
    };

    invite.usedCount += 1;

    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'member_joined',
        memberId,
        message: `成员「${displayName}」通过邀请码 ${inviteCode} 加入家庭组。`,
        timestamp: nowIso,
      },
      100
    );

    await this.saveState(state);

    return jsonResponse(
      {
        ok: true,
        familyId,
        memberId,
        memberToken,
        state: buildScopedStateResponse(state, state.members[memberId], {
          callerVersion: state.members[memberId].clientVersion,
          env: this.env,
        }),
      },
      201
    );
  }

  async handleAuthorize(request, state, caller, headerVer = '') {
    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();
    caller.lastSeenAt = nowIso;
    caller.lastHookAt = nowIso;
    const callerVer = body.hookVersion
      ? String(body.hookVersion).slice(0, 32)
      : (headerVer || caller.clientVersion);
    if (callerVer) caller.clientVersion = callerVer;

    for (const b of BUCKETS) {
      latchFreePoolWindow(state, b, nowIso);
    }

    const decision = evaluateMemberDecision(state, caller, {
      modelName: body.modelName,
      bucket: body.bucket,
      nowIso,
      offlinePendingByBucket: body.offlinePending || null,
      clientVersion: callerVer,
      env: this.env,
    });

    await this.saveState(state);

    return jsonResponse({
      ok: true,
      allowed: decision.allowed,
      bucket: decision.bucket,
      code: decision.code,
      reason: decision.reason,
      blockedBuckets: decision.blockedBuckets,
      decision,
      serverTime: nowIso,
      policy: {
        ...state.policy,
        resetReleasePolicy: normalizeResetReleasePolicy(state.policy),
        updatePolicy: normalizeUpdatePolicy(state.policy, this.env),
      },
      poolState: buildPoolView(state),
      memberState: sanitizeMemberView(state, caller, {
        forSelfCaller: true,
        callerVersion: callerVer,
        env: this.env,
      }),
      peers: buildPeersView(state, caller, this.env),
      contributions: (state.contributions || []).slice(0, 20),
    });
  }

  async handleReport(request, state, caller, headerVer = '') {
    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();
    caller.lastSeenAt = nowIso;
    if (body.fromHook) caller.lastHookAt = nowIso;
    const callerVer = body.clientVersion
      ? String(body.clientVersion).slice(0, 32)
      : (headerVer || caller.clientVersion);
    if (callerVer) caller.clientVersion = callerVer;

    const acceptedTurnIds = [];
    const duplicateTurnIds = [];
    const acceptedByBucket = { gemini: [], thirdParty: [] };
    const seenSet = new Set(state.seenTurnIds || []);

    const events = Array.isArray(body.events) ? body.events : [];
    const joinedMs = caller.joinedAt ? Date.parse(caller.joinedAt) : NaN;
    for (const evt of events) {
      if (!evt || typeof evt !== 'object') continue;
      const turnId = String(evt.turnId || '').trim();
      if (!turnId) continue;
      if (seenSet.has(turnId)) {
        duplicateTurnIds.push(turnId);
        continue;
      }

      // Skip historical pre-join events while acknowledging turnId so client drains outbox.
      const evtMs = evt.timestamp ? Date.parse(evt.timestamp) : NaN;
      if (Number.isFinite(joinedMs) && Number.isFinite(evtMs) && evtMs < joinedMs - 60_000) {
        seenSet.add(turnId);
        state.seenTurnIds.push(turnId);
        if (state.seenTurnIds.length > 500) {
          const dropped = state.seenTurnIds.shift();
          seenSet.delete(dropped);
        }
        acceptedTurnIds.push(turnId);
        continue;
      }

      const bucket = evt.bucket ? normalizeBucket(evt.bucket) : classifyModelBucket(evt.model);
      // Skip events from before the latest rollover in this bucket while acknowledging turnId.
      const rolloverMs = state.pool?.[bucket]?.lastRolloverAt ? Date.parse(state.pool[bucket].lastRolloverAt) : NaN;
      if (Number.isFinite(rolloverMs) && Number.isFinite(evtMs) && evtMs < rolloverMs - 5_000) {
        seenSet.add(turnId);
        state.seenTurnIds.push(turnId);
        if (state.seenTurnIds.length > 500) {
          const dropped = state.seenTurnIds.shift();
          seenSet.delete(dropped);
        }
        acceptedTurnIds.push(turnId);
        continue;
      }

      if (!caller.buckets[bucket]) caller.buckets[bucket] = createEmptyBucketStats();
      const mb = caller.buckets[bucket];

      const inputTokens = Math.max(0, Number(evt.inputTokens) || 0);
      const cacheReadTokens = Math.max(0, Number(evt.cacheReadTokens) || 0);
      const outputTokens = Math.max(0, Number(evt.outputTokens) || 0);
      const costUnits = Math.max(0, Number(evt.costUnits) || 0);

      mb.tokens.input += inputTokens;
      mb.tokens.cacheRead += cacheReadTokens;
      mb.tokens.output += outputTokens;
      mb.tokens.totalCostUnits += costUnits;
      mb.tokens.turns += 1;
      mb.pendingCostUnits = (mb.pendingCostUnits || 0) + costUnits;
      mb.lastReportedAt = nowIso;

      acceptedByBucket[bucket].push({
        memberId: caller.memberId,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        costUnits,
        evtMs,
      });

      seenSet.add(turnId);
      state.seenTurnIds.push(turnId);
      if (state.seenTurnIds.length > 500) {
        const dropped = state.seenTurnIds.shift();
        seenSet.delete(dropped);
      }
      acceptedTurnIds.push(turnId);
    }

    const rollovers = [];
    const rolloverDetails = [];
    const normSnap = normalizeSnapshotInput(body.snapshot);
    if (normSnap) {
      for (const b of BUCKETS) {
        if (normSnap[b]) {
          const snapBucket = normSnap.capturedAt && !normSnap[b].capturedAt
            ? { ...normSnap[b], capturedAt: normSnap.capturedAt }
            : normSnap[b];
          const prevResetMs = state.pool?.[b]?.cycleResetTime ? Date.parse(state.pool[b].cycleResetTime) : NaN;
          const postResetEvents = Number.isFinite(prevResetMs)
            ? acceptedByBucket[b].filter((e) => Number.isFinite(e.evtMs) && e.evtMs >= prevResetMs - 5_000)
            : [];
          const res = reconcileBucketSnapshot(state, caller, b, snapBucket, nowIso, { postResetEvents });
          if (res.rolledOver) {
            rollovers.push(b);
            if (res.detail) rolloverDetails.push(res.detail);
          }
        }
      }
    }

    for (const b of BUCKETS) {
      latchFreePoolWindow(state, b, nowIso);
    }

    const decision = evaluateMemberDecision(state, caller, {
      modelName: body.modelName,
      bucket: body.bucket,
      nowIso,
      offlinePendingByBucket: body.offlinePending || null,
      clientVersion: callerVer,
      env: this.env,
    });

    await this.saveState(state);

    return jsonResponse({
      ok: true,
      acceptedTurnIds,
      duplicateTurnIds,
      rollovers,
      rolloverDetails,
      needsVerificationSync: BUCKETS.some((b) => Boolean(state.pool?.[b]?.pendingUpward)),
      allowed: decision.allowed,
      decision,
      serverTime: nowIso,
      policy: {
        ...state.policy,
        resetReleasePolicy: normalizeResetReleasePolicy(state.policy),
        updatePolicy: normalizeUpdatePolicy(state.policy, this.env),
      },
      poolState: buildPoolView(state),
      memberState: sanitizeMemberView(state, caller, {
        forSelfCaller: true,
        callerVersion: callerVer,
        env: this.env,
      }),
      peers: buildPeersView(state, caller, this.env),
      contributions: (state.contributions || []).slice(0, 20),
      ...(caller.role === 'master'
        ? {
            members: Object.values(state.members).map((m) =>
              sanitizeMemberView(state, m, { forSelfCaller: false, env: this.env })
            ),
            anomalies: state.anomalies,
          }
        : {}),
    });
  }

  async handleHeartbeat(request, state, caller, headerVer = '') {
    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();
    caller.lastSeenAt = nowIso;
    const callerVer = body.clientVersion
      ? String(body.clientVersion).slice(0, 32)
      : (headerVer || caller.clientVersion);
    if (callerVer) caller.clientVersion = callerVer;
    if (body.status === 'active' || body.status === 'disconnected') {
      caller.status = body.status;
    }
    for (const b of BUCKETS) {
      latchFreePoolWindow(state, b, nowIso);
    }
    await this.saveState(state);
    return jsonResponse({ ok: true, serverTime: nowIso, memberId: caller.memberId });
  }

  async handleContribute(request, state, caller, headerVer = '') {
    const body = await this.readJson(request);
    const callerVer = headerVer || caller.clientVersion;
    if (headerVer) caller.clientVersion = headerVer;
    const res = contributeQuota(state, caller, {
      bucket: body.bucket,
      targetType: body.targetType,
      targetMemberId: body.targetMemberId,
      amountPct: body.amountPct,
      note: body.note,
      nowIso: new Date().toISOString(),
    });
    if (!res.ok) {
      return errorResponse(res.error, res.status || 400, res.code || 'CONTRIBUTE_FAILED');
    }
    await this.saveState(state);
    return jsonResponse({
      ok: true,
      contribution: res.contribution,
      state: buildScopedStateResponse(state, caller, { callerVersion: callerVer, env: this.env }),
    });
  }

  async handleCreateInvite(request, state, caller) {
    const body = await this.readJson(request);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const code = generateInviteCode();
    const expiresHours = body.expiresHours === undefined ? 168 : Math.max(1, Math.min(24 * 90, Number(body.expiresHours) || 168));
    const maxUses = body.maxUses === undefined ? 1 : Math.max(1, Math.min(50, Math.floor(Number(body.maxUses) || 1)));

    const invite = {
      code,
      label: String(body.label || '').trim().slice(0, 60),
      limits: {
        gemini: sanitizeLimit(body.geminiWeeklyLimitPct),
        thirdParty: sanitizeLimit(body.thirdPartyWeeklyLimitPct),
      },
      maxUses,
      usedCount: 0,
      expiresAt: new Date(now + expiresHours * 3600_000).toISOString(),
      createdAt: nowIso,
      createdBy: caller.memberId,
      revoked: false,
    };

    state.invites[code] = invite;
    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'invite_created',
        memberId: caller.memberId,
        message: `母号生成了邀请码 ${code}${invite.label ? `（${invite.label}）` : ''}。`,
        timestamp: nowIso,
      },
      100
    );

    await this.saveState(state);
    return jsonResponse({
      ok: true,
      invite: {
        code: invite.code,
        label: invite.label,
        geminiWeeklyLimitPct: invite.limits.gemini,
        thirdPartyWeeklyLimitPct: invite.limits.thirdParty,
        maxUses: invite.maxUses,
        usedCount: invite.usedCount,
        expiresAt: invite.expiresAt,
        createdAt: invite.createdAt,
        revoked: false,
        status: 'active',
        active: true,
      },
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    }, 201);
  }

  async handleRevokeInvite(request, state, code, caller) {
    const url = new URL(request.url);
    const purge = url.searchParams.get('purge') === '1' || url.searchParams.get('purge') === 'true';
    const normalized = String(code || '').toUpperCase();
    const invite = state.invites?.[normalized];
    if (!invite) return errorResponse('未找到该邀请码。', 404, 'INVITE_NOT_FOUND');
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (purge) {
      if (isInviteActive(invite, nowMs)) {
        return errorResponse('该邀请令牌仍然有效，请先吊销后再移除。', 400, 'INVITE_STILL_ACTIVE');
      }
      delete state.invites[normalized];
      pushCapped(
        state.events,
        {
          id: generateId('evt'),
          type: 'invite_removed',
          memberId: caller.memberId,
          message: `母号移除了失效邀请令牌 ${normalized}${invite.label ? `（${invite.label}）` : ''}。`,
          timestamp: nowIso,
        },
        100
      );
      await this.saveState(state);
      return jsonResponse({
        ok: true,
        removed: normalized,
        state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
      });
    }

    invite.revoked = true;
    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'invite_revoked',
        memberId: caller.memberId,
        message: `母号吊销了邀请码 ${normalized}${invite.label ? `（${invite.label}）` : ''}。`,
        timestamp: nowIso,
      },
      100
    );
    await this.saveState(state);
    return jsonResponse({
      ok: true,
      revoked: normalized,
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    });
  }

  async handleClearInactiveInvites(state, caller) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const removedCodes = [];
    for (const [code, inv] of Object.entries(state.invites || {})) {
      if (!isInviteActive(inv, nowMs)) {
        removedCodes.push(code);
        delete state.invites[code];
      }
    }
    if (removedCodes.length > 0) {
      pushCapped(
        state.events,
        {
          id: generateId('evt'),
          type: 'invites_cleaned',
          memberId: caller.memberId,
          removedCount: removedCodes.length,
          message: `母号批量清理了 ${removedCodes.length} 个失效邀请令牌。`,
          timestamp: nowIso,
        },
        100
      );
      await this.saveState(state);
    }
    return jsonResponse({
      ok: true,
      removedCount: removedCodes.length,
      removedCodes,
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    });
  }

  async handleUpdateMember(request, state, targetMemberId, caller) {
    const target = state.members?.[targetMemberId];
    if (!target) return errorResponse('未找到该成员。', 404, 'MEMBER_NOT_FOUND');

    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();
    const changes = [];

    if (body.displayName !== undefined) {
      target.displayName = String(body.displayName).trim().slice(0, 60) || target.displayName;
      changes.push(`名称=${target.displayName}`);
    }
    if (body.note !== undefined) {
      target.note = String(body.note).trim().slice(0, 120);
    }
    if (body.geminiWeeklyLimitPct !== undefined) {
      target.limits.gemini = sanitizeLimit(body.geminiWeeklyLimitPct);
      changes.push(`Gemini上限=${target.limits.gemini === null ? '不限' : target.limits.gemini + '%'}`);
    }
    if (body.thirdPartyWeeklyLimitPct !== undefined) {
      target.limits.thirdParty = sanitizeLimit(body.thirdPartyWeeklyLimitPct);
      changes.push(`Claude/GPT上限=${target.limits.thirdParty === null ? '不限' : target.limits.thirdParty + '%'}`);
    }
    if (body.paused !== undefined) {
      target.paused = Boolean(body.paused);
      changes.push(target.paused ? '已暂停' : '已恢复');
    }
    if (body.resetUsage) {
      return errorResponse(
        '手动重置成员用量功能已移除，成员额度由云端根据实际查询余量自动校准，并在官方/自然/重置卡重置时自动全员重置。',
        400,
        'MANUAL_RESET_REMOVED'
      );
    }

    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'member_updated',
        memberId: target.memberId,
        message: `母号更新成员「${target.displayName}」：${changes.join('，') || '无变更'}`,
        timestamp: nowIso,
      },
      100
    );

    await this.saveState(state);
    return jsonResponse({
      ok: true,
      member: sanitizeMemberView(state, target),
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    });
  }

  async handleDeleteMember(state, targetMemberId, caller) {
    const target = state.members?.[targetMemberId];
    if (!target) return errorResponse('未找到该成员。', 404, 'MEMBER_NOT_FOUND');
    if (target.role === 'master') return errorResponse('不能移除母号本身。', 400, 'CANNOT_DELETE_MASTER');

    const name = target.displayName;
    delete state.members[targetMemberId];

    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'member_removed',
        memberId: targetMemberId,
        message: `母号已移除成员「${name}」并吊销其令牌。`,
        timestamp: new Date().toISOString(),
      },
      100
    );

    await this.saveState(state);
    return jsonResponse({
      ok: true,
      removedMemberId: targetMemberId,
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    });
  }

  async handleUpdatePolicy(request, state, caller) {
    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();

    if (body.familyName !== undefined) {
      state.policy.familyName = String(body.familyName).trim().slice(0, 60) || state.policy.familyName;
    }
    if (body.mode === 'shared_pool' || body.mode === 'individual') {
      state.policy.mode = body.mode;
    }
    // v1.3.3: reserve floor removed; always keep 0% so 100% of real quota is allocatable.
    state.policy.reserveFloorPct = { gemini: 0, thirdParty: 0 };
    if (body.offlinePolicy && typeof body.offlinePolicy === 'object') {
      if (['grace_strict', 'strict', 'cache_only'].includes(body.offlinePolicy.mode)) {
        state.policy.offlinePolicy.mode = body.offlinePolicy.mode;
      }
      if (body.offlinePolicy.graceMinutes !== undefined) {
        state.policy.offlinePolicy.graceMinutes = Math.max(0, Math.min(1440, Math.round(Number(body.offlinePolicy.graceMinutes) || 0)));
      }
    }
    if (body.allowMasterSelfBlock !== undefined) {
      state.policy.allowMasterSelfBlock = Boolean(body.allowMasterSelfBlock);
    }
    if (body.resetReleasePolicy && typeof body.resetReleasePolicy === 'object') {
      state.policy.resetReleasePolicy = sanitizeResetReleasePolicyPatch(state.policy, body.resetReleasePolicy);
    }
    if (body.updatePolicy && typeof body.updatePolicy === 'object') {
      const upRes = sanitizeUpdatePolicyPatch(state.policy, body.updatePolicy, caller.displayName, nowIso);
      if (!upRes.ok) {
        return errorResponse(upRes.error, 400, upRes.code || 'INVALID_UPDATE_POLICY');
      }
      state.policy.updatePolicy = upRes.value;
    }

    const rel = normalizeResetReleasePolicy(state.policy);
    const up = normalizeUpdatePolicy(state.policy, this.env);
    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'policy_updated',
        memberId: caller.memberId,
        message: `母号更新全局策略（模式=${state.policy.mode}，100%真实额度全额分配，离线策略=${state.policy.offlinePolicy.mode}/${state.policy.offlinePolicy.graceMinutes}分钟，重置提醒=${rel.noticeHoursBeforeReset}h，自由池=${rel.freePoolEnabled ? `开启/${rel.freePoolHoursBeforeReset}h` : '关闭'}，强制更新=${up.forceUpdate ? `v${up.minRequiredVersion}` : '关闭'}）。`,
        timestamp: nowIso,
      },
      100
    );

    await this.saveState(state);
    return jsonResponse({
      ok: true,
      policy: {
        ...state.policy,
        resetReleasePolicy: rel,
        updatePolicy: up,
      },
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    });
  }

  async handleArbitrate(request, state, caller) {
    const body = await this.readJson(request);
    const res = arbitrateUnattributedQuota(state, caller, {
      bucket: body.bucket,
      amountPct: body.amountPct,
      memberIds: body.memberIds,
      includeMaster: body.includeMaster,
      note: body.note,
      nowIso: new Date().toISOString(),
    });
    if (!res.ok) {
      return errorResponse(res.error, res.status || 400, res.code || 'ARBITRATION_FAILED');
    }
    await this.saveState(state);
    return jsonResponse({
      ok: true,
      arbitration: res.arbitration,
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    });
  }

  async handleUndoRollover(request, state, caller) {
    const body = await this.readJson(request);
    const res = undoLastBonusRollover(state, caller, {
      bucket: body.bucket,
      rescaleToActual: body.rescaleToActual === undefined ? true : Boolean(body.rescaleToActual),
      nowIso: new Date().toISOString(),
    });
    if (!res.ok) {
      return errorResponse(res.error, res.status || 400, res.code || 'UNDO_ROLLOVER_FAILED');
    }
    await this.saveState(state);
    return jsonResponse({
      ok: true,
      undo: res.undo,
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    });
  }

  _githubUpdateConfig() {
    const repo = String(this.env?.GITHUB_REPO || 'TomSonny/FamilyGroup').trim();
    const branch = String(this.env?.GITHUB_BRANCH || 'main').trim();
    const ghToken = String(this.env?.GITHUB_TOKEN || '').trim();
    const headers = {
      'user-agent': 'family-quota-guard-worker',
    };
    if (ghToken) {
      headers.authorization = `Bearer ${ghToken}`;
    }
    return { repo, branch, ghToken, headers };
  }

  async _fetchLatestRemoteInfo(state = null) {
    const { repo, branch, ghToken, headers } = this._githubUpdateConfig();
    const minExpected = state ? normalizeUpdatePolicy(state.policy, this.env).minRequiredVersion : null;
    let manifest = null;

    if (!ghToken) {
      try {
        const rawRes = await fetch(
          `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/plugin.json?t=${Date.now()}`,
          { headers: { 'user-agent': 'family-quota-guard-worker', 'cache-control': 'no-cache' } }
        );
        if (rawRes.ok) {
          const parsed = await rawRes.json();
          const rawVer = String(parsed?.version || '').trim();
          if (!minExpected || !rawVer || compareSemver(rawVer, minExpected) >= 0) {
            manifest = parsed;
          }
        }
      } catch {
        // fall through to API
      }
    }

    if (!manifest) {
      const apiRes = await fetch(
        `https://api.github.com/repos/${repo}/contents/plugin.json?ref=${encodeURIComponent(branch)}`,
        {
          headers: { ...headers, accept: 'application/vnd.github.raw+json' },
        }
      );
      if (!apiRes.ok) {
        if (apiRes.status === 404) {
          return {
            ok: false,
            status: 404,
            code: 'GITHUB_REPO_PRIVATE_OR_MISSING',
            error: `无法访问仓库 ${repo}（可能为私有仓库）。请将仓库设为 Public，或在 cloudflare-worker 目录执行 npx wrangler secret put GITHUB_TOKEN 配置只读 PAT。`,
          };
        }
        return {
          ok: false,
          status: apiRes.status === 403 ? 502 : apiRes.status,
          code: 'GITHUB_UPSTREAM_ERROR',
          error: `GitHub 接口返回 HTTP ${apiRes.status}`,
        };
      }
      manifest = await apiRes.json();
    }

    const remoteVersion = String(manifest?.version || '').trim();
    if (!remoteVersion) {
      return {
        ok: false,
        status: 502,
        code: 'INVALID_REMOTE_MANIFEST',
        error: '远端 plugin.json 缺少 version 字段。',
      };
    }

    let remoteSha = null;
    let commitMessage = null;
    let commitDate = null;
    try {
      const commitRes = await fetch(
        `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`,
        { headers: { ...headers, accept: 'application/vnd.github+json' } }
      );
      if (commitRes.ok) {
        const c = await commitRes.json();
        remoteSha = c?.sha ? String(c.sha).slice(0, 7) : null;
        commitMessage = c?.commit?.message ? String(c.commit.message).split(/\r?\n/)[0].slice(0, 120) : null;
        commitDate = c?.commit?.committer?.date || c?.commit?.author?.date || null;
      }
    } catch {
      // optional metadata
    }

    return {
      ok: true,
      repoSlug: repo,
      repoUrl: `https://github.com/${repo}`,
      branch,
      remoteVersion,
      remoteSha,
      commitMessage,
      commitDate,
      viaWorkerProxy: true,
    };
  }

  async handlePushUpdate(request, state, caller) {
    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();
    const forceUpdate = body.forceUpdate === undefined ? true : Boolean(body.forceUpdate);
    let minRequiredVersion = body.minRequiredVersion;

    if (body.useLatestRemote || (forceUpdate && (minRequiredVersion === undefined || minRequiredVersion === null || String(minRequiredVersion).trim() === ''))) {
      const latest = await this._fetchLatestRemoteInfo(state);
      if (latest.ok && latest.remoteVersion) {
        minRequiredVersion = latest.remoteVersion;
      } else if (!minRequiredVersion) {
        minRequiredVersion = normalizeSemver(caller.clientVersion) || '1.3.6';
      }
    }

    const upRes = sanitizeUpdatePolicyPatch(
      state.policy,
      {
        minRequiredVersion,
        forceUpdate,
        updateMessage: body.updateMessage,
      },
      caller.displayName,
      nowIso
    );
    if (!upRes.ok) {
      return errorResponse(upRes.error, 400, upRes.code || 'INVALID_UPDATE_POLICY');
    }

    state.policy.updatePolicy = upRes.value;
    const msg = upRes.value.forceUpdate
      ? `母号「${caller.displayName}」推送了强制热更新 v${upRes.value.minRequiredVersion}${upRes.value.updateMessage ? `：${upRes.value.updateMessage}` : ''}（低版本成员需更新后方可继续使用）。`
      : `母号「${caller.displayName}」更新了版本推送策略（强制更新：关闭${upRes.value.minRequiredVersion ? `，目标 v${upRes.value.minRequiredVersion}` : ''}）。`;

    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'update_pushed',
        memberId: caller.memberId,
        minRequiredVersion: upRes.value.minRequiredVersion,
        forceUpdate: upRes.value.forceUpdate,
        updateMessage: upRes.value.updateMessage,
        message: msg,
        timestamp: nowIso,
      },
      100
    );

    await this.saveState(state);
    return jsonResponse({
      ok: true,
      updatePolicy: normalizeUpdatePolicy(state.policy, this.env),
      state: buildScopedStateResponse(state, caller, { callerVersion: caller.clientVersion, env: this.env }),
    });
  }

  async handleUpdateLatest(state = null) {
    const res = await this._fetchLatestRemoteInfo(state);
    if (!res.ok) {
      return errorResponse(res.error, res.status, res.code);
    }
    return jsonResponse(res);
  }

  async handleUpdateArchive(request) {
    const url = new URL(request.url);
    const format = url.searchParams.get('format') === 'tarball' ? 'tarball' : 'zip';
    const { repo, branch, headers } = this._githubUpdateConfig();
    const endpoint = `https://api.github.com/repos/${repo}/${format === 'tarball' ? 'tarball' : 'zipball'}/${encodeURIComponent(branch)}`;

    const ghRes = await fetch(endpoint, {
      headers: { ...headers, accept: 'application/vnd.github+json' },
      redirect: 'follow',
    });

    if (!ghRes.ok) {
      if (ghRes.status === 404) {
        return errorResponse(
          `无法下载仓库 ${repo} 更新包（可能为私有仓库）。请将仓库设为 Public，或在 Worker 配置只读 GITHUB_TOKEN。`,
          404,
          'GITHUB_REPO_PRIVATE_OR_MISSING'
        );
      }
      return errorResponse(`下载更新包失败（GitHub HTTP ${ghRes.status}）`, 502, 'GITHUB_ARCHIVE_ERROR');
    }

    return new Response(ghRes.body, {
      status: 200,
      headers: {
        'content-type': format === 'tarball' ? 'application/gzip' : 'application/zip',
        'cache-control': 'no-store',
      },
    });
  }
}

export { BUCKETS, DEFAULT_RESET_RELEASE_POLICY, DEFAULT_UPDATE_POLICY, getMemberEffectiveUsedPct, normalizeSnapshotInput };
