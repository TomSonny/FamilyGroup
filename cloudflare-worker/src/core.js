import {
  BUCKETS,
  BUCKET_LABELS,
  DEFAULT_RESET_RELEASE_POLICY,
  arbitrateUnattributedQuota,
  clampPct,
  classifyModelBucket,
  computeBucketResetWindow,
  createEmptyBucketStats,
  createInitialFamilyState,
  evaluateMemberDecision,
  getMemberEffectiveUsedPct,
  latchFreePoolWindow,
  normalizeBucket,
  normalizeResetReleasePolicy,
  pushCapped,
  reconcileBucketSnapshot,
  roundPct,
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
    freePoolIncludeReserveFloor: patch.freePoolIncludeReserveFloor === undefined
      ? base.freePoolIncludeReserveFloor
      : Boolean(patch.freePoolIncludeReserveFloor),
    freePoolAllowZeroCapMembers: patch.freePoolAllowZeroCapMembers === undefined
      ? base.freePoolAllowZeroCapMembers
      : Boolean(patch.freePoolAllowZeroCapMembers),
  };
}

function extractBearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return (request.headers.get('x-fqg-token') || '').trim();
}

function sanitizeMemberView(state, member) {
  const nowIso = new Date().toISOString();
  const decision = evaluateMemberDecision(state, member, { nowIso });
  return {
    memberId: member.memberId,
    displayName: member.displayName,
    role: member.role,
    paused: Boolean(member.paused),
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
    usage: {
      gemini: {
        usedPct: decision.buckets.gemini.usedPct,
        attributedUsedPct: roundPct(member.buckets?.gemini?.attributedUsedPct || 0),
        arbitratedUsedPct: roundPct(member.buckets?.gemini?.arbitratedUsedPct || 0),
        freePoolUsedPct: roundPct(member.buckets?.gemini?.freePoolUsedPct || 0),
        freePoolActive: Boolean(decision.buckets.gemini.freePoolActive),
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
        attributedUsedPct: roundPct(member.buckets?.thirdParty?.attributedUsedPct || 0),
        arbitratedUsedPct: roundPct(member.buckets?.thirdParty?.arbitratedUsedPct || 0),
        freePoolUsedPct: roundPct(member.buckets?.thirdParty?.freePoolUsedPct || 0),
        freePoolActive: Boolean(decision.buckets.thirdParty.freePoolActive),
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

function buildPoolView(state, nowMs = Date.now()) {
  const out = {};
  for (const b of BUCKETS) {
    const p = state.pool[b];
    const win = computeBucketResetWindow(p, state.policy, b, nowMs);
    const latchedForCycle = Boolean(p.cycleResetTime && p.freePoolCycleResetTime === p.cycleResetTime);
    const allocatedPct = win.inFreePoolWindow
      ? (latchedForCycle && typeof p.freePoolSnapshotRemainingPct === 'number'
          ? p.freePoolSnapshotRemainingPct
          : win.freePoolRemainingPct)
      : 0;
    const freeUsedPct = latchedForCycle ? roundPct(p.freePoolUsedPct || 0) : 0;
    out[b] = {
      remainingPct: typeof p.remainingFraction === 'number' ? roundPct(p.remainingFraction * 100) : null,
      usedPct: typeof p.remainingFraction === 'number' ? clampPct((1 - p.remainingFraction) * 100) : null,
      fiveHourRemainingPct: typeof p.fiveHourRemainingFraction === 'number' ? roundPct(p.fiveHourRemainingFraction * 100) : null,
      fiveHourResetTime: p.fiveHourResetTime || null,
      masterFiveHourRemainingPct: typeof p.masterFiveHourRemainingFraction === 'number'
        ? roundPct(p.masterFiveHourRemainingFraction * 100)
        : (typeof p.fiveHourRemainingFraction === 'number' ? roundPct(p.fiveHourRemainingFraction * 100) : null),
      masterFiveHourResetTime: p.masterFiveHourResetTime || p.fiveHourResetTime || null,
      masterFiveHourSnapshotAt: p.masterFiveHourSnapshotAt || p.lastSnapshotAt || null,
      cycleResetTime: p.cycleResetTime || null,
      lastSnapshotAt: p.lastSnapshotAt || null,
      lastSnapshotBy: p.lastSnapshotBy || null,
      pctPerCostUnit: p.pctPerCostUnit,
      calibratedSamples: p.calibratedSamples || 0,
      unattributedUsedPct: roundPct(p.unattributedUsedPct || 0),
      reserveFloorPct: Number(state.policy?.reserveFloorPct?.[b] ?? 0),
      freePool: {
        enabled: win.freePoolEnabled,
        active: win.freePoolActive,
        hoursBeforeReset: win.freePoolHoursBeforeReset,
        msUntilReset: win.msUntilReset,
        allocatedPct,
        remainingPct: win.freePoolActive ? win.freePoolRemainingPct : 0,
        usedPct: freeUsedPct,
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

function buildScopedStateResponse(state, caller) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const isMaster = caller.role === 'master';
  const poolState = buildPoolView(state, nowMs);
  const selfView = sanitizeMemberView(state, caller);

  const base = {
    familyId: state.familyId,
    serverTime: nowIso,
    policy: {
      ...state.policy,
      resetReleasePolicy: normalizeResetReleasePolicy(state.policy),
    },
    poolState,
    memberState: selfView,
    role: caller.role,
  };

  if (!isMaster) {
    return base;
  }

  const members = Object.values(state.members).map((m) => sanitizeMemberView(state, m));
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
    active: !inv.revoked && inv.usedCount < inv.maxUses && (!inv.expiresAt || Date.parse(inv.expiresAt) > Date.now()),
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

  // Accept already-normalized shape: { gemini: { weeklyRemainingFraction, ... }, thirdParty: { ... } }
  if (snapshot.gemini || snapshot.thirdParty) {
    return snapshot;
  }

  // Also accept raw `agy usage --json` shape directly
  const groups = snapshot?.command?.data?.groups || snapshot?.groups;
  if (!Array.isArray(groups)) return null;

  const out = {};
  for (const g of groups) {
    for (const bucket of g.buckets || []) {
      const id = String(bucket.id || '').toLowerCase();
      if (id === 'gemini-weekly') {
        out.gemini = { ...(out.gemini || {}), weeklyRemainingFraction: bucket.remaining_fraction, weeklyResetTime: bucket.reset_time || null };
      } else if (id === 'gemini-5h') {
        out.gemini = { ...(out.gemini || {}), fiveHourRemainingFraction: bucket.remaining_fraction, fiveHourResetTime: bucket.reset_time || null };
      } else if (id === '3p-weekly') {
        out.thirdParty = { ...(out.thirdParty || {}), weeklyRemainingFraction: bucket.remaining_fraction, weeklyResetTime: bucket.reset_time || null };
      } else if (id === '3p-5h') {
        out.thirdParty = { ...(out.thirdParty || {}), fiveHourRemainingFraction: bucket.remaining_fraction, fiveHourResetTime: bucket.reset_time || null };
      }
    }
  }
  return out;
}

function pruneStateForStorage(state) {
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
    return (await this.storage.get(STATE_KEY)) || null;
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
      return jsonResponse({ ok: true, service: 'family-quota-guard-sync', version: '1.0.0' });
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

    if (method === 'GET' && subPath === 'state') {
      return jsonResponse({ ok: true, ...buildScopedStateResponse(state, caller) });
    }
    if (method === 'POST' && subPath === 'authorize') {
      return this.handleAuthorize(request, state, caller);
    }
    if (method === 'POST' && subPath === 'report') {
      return this.handleReport(request, state, caller);
    }
    if (method === 'POST' && subPath === 'heartbeat') {
      return this.handleHeartbeat(request, state, caller);
    }
    if (method === 'GET' && subPath === 'updates/latest') {
      return this.handleUpdateLatest();
    }
    if (method === 'GET' && subPath === 'updates/archive') {
      return this.handleUpdateArchive(request);
    }

    // Master-only endpoints
    if (caller.role !== 'master') {
      return errorResponse('仅母号可执行此管理操作。', 403, 'MASTER_ONLY');
    }

    if (method === 'POST' && subPath === 'invites') {
      return this.handleCreateInvite(request, state, caller);
    }
    const inviteMatch = subPath.match(/^invites\/([^/]+)$/);
    if (method === 'DELETE' && inviteMatch) {
      return this.handleRevokeInvite(state, decodeURIComponent(inviteMatch[1]), caller);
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
    if (body.reserveFloorPct && typeof body.reserveFloorPct === 'object') {
      if (body.reserveFloorPct.gemini !== undefined) {
        state.policy.reserveFloorPct.gemini = clampPct(body.reserveFloorPct.gemini);
      }
      if (body.reserveFloorPct.thirdParty !== undefined) {
        state.policy.reserveFloorPct.thirdParty = clampPct(body.reserveFloorPct.thirdParty);
      }
    }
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
        state: buildScopedStateResponse(state, state.members[masterMemberId]),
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
        state: buildScopedStateResponse(state, state.members[memberId]),
      },
      201
    );
  }

  async handleAuthorize(request, state, caller) {
    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();
    caller.lastSeenAt = nowIso;
    caller.lastHookAt = nowIso;
    if (body.hookVersion) caller.clientVersion = String(body.hookVersion).slice(0, 32);

    for (const b of BUCKETS) {
      latchFreePoolWindow(state, b, nowIso);
    }

    const decision = evaluateMemberDecision(state, caller, {
      modelName: body.modelName,
      bucket: body.bucket,
      nowIso,
      offlinePendingByBucket: body.offlinePending || null,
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
      },
      poolState: buildPoolView(state),
      memberState: sanitizeMemberView(state, caller),
    });
  }

  async handleReport(request, state, caller) {
    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();
    caller.lastSeenAt = nowIso;
    if (body.fromHook) caller.lastHookAt = nowIso;
    if (body.clientVersion) caller.clientVersion = String(body.clientVersion).slice(0, 32);

    const acceptedTurnIds = [];
    const duplicateTurnIds = [];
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

      seenSet.add(turnId);
      state.seenTurnIds.push(turnId);
      if (state.seenTurnIds.length > 500) {
        const dropped = state.seenTurnIds.shift();
        seenSet.delete(dropped);
      }
      acceptedTurnIds.push(turnId);
    }

    const rollovers = [];
    const normSnap = normalizeSnapshotInput(body.snapshot);
    if (normSnap) {
      for (const b of BUCKETS) {
        if (normSnap[b]) {
          const res = reconcileBucketSnapshot(state, caller, b, normSnap[b], nowIso);
          if (res.rolledOver) rollovers.push(b);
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
    });

    await this.saveState(state);

    return jsonResponse({
      ok: true,
      acceptedTurnIds,
      duplicateTurnIds,
      rollovers,
      allowed: decision.allowed,
      decision,
      serverTime: nowIso,
      policy: {
        ...state.policy,
        resetReleasePolicy: normalizeResetReleasePolicy(state.policy),
      },
      poolState: buildPoolView(state),
      memberState: sanitizeMemberView(state, caller),
      ...(caller.role === 'master' ? { members: Object.values(state.members).map((m) => sanitizeMemberView(state, m)), anomalies: state.anomalies } : {}),
    });
  }

  async handleHeartbeat(request, state, caller) {
    const body = await this.readJson(request);
    const nowIso = new Date().toISOString();
    caller.lastSeenAt = nowIso;
    if (body.clientVersion) caller.clientVersion = String(body.clientVersion).slice(0, 32);
    if (body.status === 'active' || body.status === 'disconnected') {
      caller.status = body.status;
    }
    for (const b of BUCKETS) {
      latchFreePoolWindow(state, b, nowIso);
    }
    await this.saveState(state);
    return jsonResponse({ ok: true, serverTime: nowIso, memberId: caller.memberId });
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
        active: true,
      },
      state: buildScopedStateResponse(state, caller),
    }, 201);
  }

  async handleRevokeInvite(state, code, caller) {
    const normalized = String(code || '').toUpperCase();
    const invite = state.invites?.[normalized];
    if (!invite) return errorResponse('未找到该邀请码。', 404, 'INVITE_NOT_FOUND');
    invite.revoked = true;
    await this.saveState(state);
    return jsonResponse({ ok: true, revoked: normalized, state: buildScopedStateResponse(state, caller) });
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
      const targetBuckets = body.resetBucket ? [normalizeBucket(body.resetBucket)] : BUCKETS;
      for (const b of targetBuckets) {
        const prev = target.buckets?.[b] || createEmptyBucketStats();
        target.buckets[b] = {
          ...createEmptyBucketStats(),
          ownRemainingFraction: prev.ownRemainingFraction,
          ownResetTime: prev.ownResetTime,
        };
      }
      changes.push(`已重置用量(${targetBuckets.join(',')})`);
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
      state: buildScopedStateResponse(state, caller),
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
    return jsonResponse({ ok: true, removedMemberId: targetMemberId, state: buildScopedStateResponse(state, caller) });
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
    if (body.reserveFloorPct && typeof body.reserveFloorPct === 'object') {
      if (body.reserveFloorPct.gemini !== undefined) {
        state.policy.reserveFloorPct.gemini = clampPct(body.reserveFloorPct.gemini);
      }
      if (body.reserveFloorPct.thirdParty !== undefined) {
        state.policy.reserveFloorPct.thirdParty = clampPct(body.reserveFloorPct.thirdParty);
      }
    }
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

    const rel = normalizeResetReleasePolicy(state.policy);
    pushCapped(
      state.events,
      {
        id: generateId('evt'),
        type: 'policy_updated',
        memberId: caller.memberId,
        message: `母号更新全局策略（模式=${state.policy.mode}，预留底线 G:${state.policy.reserveFloorPct.gemini}%/3P:${state.policy.reserveFloorPct.thirdParty}%，离线策略=${state.policy.offlinePolicy.mode}/${state.policy.offlinePolicy.graceMinutes}分钟，重置提醒=${rel.noticeHoursBeforeReset}h，自由池=${rel.freePoolEnabled ? `开启/${rel.freePoolHoursBeforeReset}h` : '关闭'}）。`,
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
      },
      state: buildScopedStateResponse(state, caller),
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
      state: buildScopedStateResponse(state, caller),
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

  async handleUpdateLatest() {
    const { repo, branch, ghToken, headers } = this._githubUpdateConfig();
    let manifest = null;
    let lastStatus = 0;

    if (!ghToken) {
      try {
        const rawRes = await fetch(
          `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/plugin.json?t=${Date.now()}`,
          { headers: { 'user-agent': 'family-quota-guard-worker', 'cache-control': 'no-cache' } }
        );
        lastStatus = rawRes.status;
        if (rawRes.ok) {
          manifest = await rawRes.json();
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
      lastStatus = apiRes.status;
      if (!apiRes.ok) {
        if (apiRes.status === 404) {
          return errorResponse(
            `无法访问仓库 ${repo}（可能为私有仓库）。请将仓库设为 Public，或在 cloudflare-worker 目录执行 npx wrangler secret put GITHUB_TOKEN 配置只读 PAT。`,
            404,
            'GITHUB_REPO_PRIVATE_OR_MISSING'
          );
        }
        return errorResponse(`GitHub 接口返回 HTTP ${apiRes.status}`, apiRes.status === 403 ? 502 : apiRes.status, 'GITHUB_UPSTREAM_ERROR');
      }
      manifest = await apiRes.json();
    }

    const remoteVersion = String(manifest?.version || '').trim();
    if (!remoteVersion) {
      return errorResponse('远端 plugin.json 缺少 version 字段。', 502, 'INVALID_REMOTE_MANIFEST');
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

    return jsonResponse({
      ok: true,
      repoSlug: repo,
      repoUrl: `https://github.com/${repo}`,
      branch,
      remoteVersion,
      remoteSha,
      commitMessage,
      commitDate,
      viaWorkerProxy: true,
    });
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

export { BUCKETS, DEFAULT_RESET_RELEASE_POLICY, getMemberEffectiveUsedPct, normalizeSnapshotInput };
