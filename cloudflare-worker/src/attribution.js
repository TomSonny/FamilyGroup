export const BUCKETS = ['gemini', 'thirdParty'];

export const DEFAULT_RESET_RELEASE_POLICY = {
  noticeHoursBeforeReset: 4,
  freePoolEnabled: true,
  freePoolHoursBeforeReset: 4,
  freePoolIncludeReserveFloor: true,
  freePoolAllowZeroCapMembers: true,
};

export const DEFAULT_UPDATE_POLICY = {
  minRequiredVersion: null,
  forceUpdate: false,
  updateMessage: '',
  pushedAt: null,
  pushedBy: null,
};

export const DEFAULT_POLICY = {
  mode: 'shared_pool', // 'shared_pool' | 'individual'
  reserveFloorPct: {
    gemini: 0,
    thirdParty: 0,
  },
  offlinePolicy: {
    mode: 'grace_strict', // 'grace_strict' | 'strict' | 'cache_only'
    graceMinutes: 10,
  },
  resetReleasePolicy: { ...DEFAULT_RESET_RELEASE_POLICY },
  updatePolicy: { ...DEFAULT_UPDATE_POLICY },
  allowMasterSelfBlock: false,
  familyName: '我的家庭组',
};

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => {
        const parsed = parseInt(n, 10);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function normalizeSemver(v) {
  if (v === null || v === undefined) return null;
  const cleaned = String(v).trim().replace(/^v/i, '');
  if (!cleaned) return null;
  if (!/^\d+\.\d+\.\d+$/.test(cleaned)) return null;
  return cleaned;
}

export function normalizeUpdatePolicy(policy, env = {}) {
  const raw = policy?.updatePolicy && typeof policy.updatePolicy === 'object'
    ? policy.updatePolicy
    : {};
  let minRequiredVersion = normalizeSemver(raw.minRequiredVersion);
  let forceUpdate = Boolean(raw.forceUpdate && minRequiredVersion);
  const updateMessage = String(raw.updateMessage || '').trim().slice(0, 200);
  const pushedAt = raw.pushedAt || null;
  const pushedBy = raw.pushedBy || null;

  const envVer = normalizeSemver(env?.MIN_REQUIRED_VERSION);
  if (envVer && (!minRequiredVersion || compareSemver(envVer, minRequiredVersion) > 0)) {
    minRequiredVersion = envVer;
  }
  if ((env?.FORCE_UPDATE === 'true' || env?.FORCE_UPDATE === '1') && minRequiredVersion) {
    forceUpdate = true;
  }

  return {
    minRequiredVersion,
    forceUpdate,
    updateMessage,
    pushedAt,
    pushedBy,
  };
}

export function isVersionOutdated(clientVersion, updatePolicy) {
  return Boolean(
    updatePolicy?.forceUpdate &&
    updatePolicy?.minRequiredVersion &&
    compareSemver(clientVersion || '0.0.0', updatePolicy.minRequiredVersion) < 0
  );
}

export function normalizeResetReleasePolicy(policy) {
  const raw = policy?.resetReleasePolicy && typeof policy.resetReleasePolicy === 'object'
    ? policy.resetReleasePolicy
    : {};
  const clampHours = (val, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(48, Math.round(n * 100) / 100));
  };
  return {
    noticeHoursBeforeReset: clampHours(raw.noticeHoursBeforeReset, DEFAULT_RESET_RELEASE_POLICY.noticeHoursBeforeReset),
    freePoolEnabled: raw.freePoolEnabled === undefined
      ? DEFAULT_RESET_RELEASE_POLICY.freePoolEnabled
      : Boolean(raw.freePoolEnabled),
    freePoolHoursBeforeReset: clampHours(raw.freePoolHoursBeforeReset, DEFAULT_RESET_RELEASE_POLICY.freePoolHoursBeforeReset),
    freePoolIncludeReserveFloor: true,
    freePoolAllowZeroCapMembers: raw.freePoolAllowZeroCapMembers === undefined
      ? DEFAULT_RESET_RELEASE_POLICY.freePoolAllowZeroCapMembers
      : Boolean(raw.freePoolAllowZeroCapMembers),
  };
}

export const BUCKET_LABELS = {
  gemini: 'Gemini 周额度',
  thirdParty: 'Claude / GPT 第三方周额度',
};

export function normalizeBucket(input) {
  if (!input) return 'gemini';
  const s = String(input).toLowerCase();
  if (s === 'thirdparty' || s === 'third_party' || s === '3p' || s.includes('claude') || s.includes('opus') || s.includes('sonnet') || s.includes('haiku') || s.includes('gpt') || /\bo[134]\b/.test(s)) {
    return 'thirdParty';
  }
  return 'gemini';
}

export function resolveModelBucketStrict(modelName) {
  if (!modelName) return 'unknown';
  const s = String(modelName).trim().toLowerCase();
  if (!s) return 'unknown';
  if (/(claude|opus|sonnet|haiku|gpt|o1|o3|o4|3p|third[_-]?party|anthropic|openai|codex)/.test(s)) {
    return 'thirdParty';
  }
  if (/(gemini|neon|carbon|helium|hydrogen|orchestrator|flash|pro|ultra)/.test(s)) {
    return 'gemini';
  }
  return 'unknown';
}

export function classifyModelBucket(modelName) {
  return resolveModelBucketStrict(modelName) === 'thirdParty' ? 'thirdParty' : 'gemini';
}

export function clampPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 1000) / 1000));
}

export function roundPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

export function createEmptyBucketStats() {
  return {
    attributedUsedPct: 0,
    arbitratedUsedPct: 0,
    freePoolUsedPct: 0,
    contributedToFreePoolPct: 0,
    giftedOutPct: 0,
    giftedInPct: 0,
    pendingCostUnits: 0,
    ownRemainingFraction: null,
    ownResetTime: null,
    tokens: {
      input: 0,
      cacheRead: 0,
      output: 0,
      totalCostUnits: 0,
      turns: 0,
    },
    lastReportedAt: null,
  };
}

export function createEmptyPoolBucket() {
  return {
    remainingFraction: null,
    cycleStartRemainingFraction: 1,
    cycleLowestRemainingFraction: null,
    lastRolloverAt: null,
    lastRolloverReason: null,
    lastCalibratedAt: null,
    lastCalibrationDeltaPct: 0,
    fiveHourRemainingFraction: null,
    fiveHourResetTime: null,
    masterFiveHourRemainingFraction: null,
    masterFiveHourResetTime: null,
    masterFiveHourSnapshotAt: null,
    cycleResetTime: null,
    lastSnapshotAt: null,
    lastSnapshotBy: null,
    lastSnapshotCapturedAt: null,
    lastRawRemainingFraction: null,
    pendingUpward: null,
    pctPerCostUnit: 1e-7, // Conservative prior: 10M cost units ~ 1%
    calibratedSamples: 0,
    unattributedUsedPct: 0,
    freePoolSnapshotRemainingPct: null,
    freePoolCycleResetTime: null,
    freePoolUsedPct: 0,
    freePoolEnteredAt: null,
    contributedFreePoolTotalPct: 0,
    contributedFreePoolUsedPct: 0,
  };
}

export function createInitialFamilyState({ familyId, familyName, nowIso }) {
  return {
    schemaVersion: 1,
    familyId,
    createdAt: nowIso,
    updatedAt: nowIso,
    policy: {
      ...DEFAULT_POLICY,
      reserveFloorPct: { ...DEFAULT_POLICY.reserveFloorPct },
      offlinePolicy: { ...DEFAULT_POLICY.offlinePolicy },
      resetReleasePolicy: { ...DEFAULT_RESET_RELEASE_POLICY },
      updatePolicy: { ...DEFAULT_UPDATE_POLICY },
      familyName: familyName || DEFAULT_POLICY.familyName,
    },
    pool: {
      gemini: createEmptyPoolBucket(),
      thirdParty: createEmptyPoolBucket(),
    },
    members: {},
    invites: {},
    contributions: [], // newest first, cap 50
    anomalies: [], // newest first, cap 50
    events: [], // newest first, cap 100
    history: [], // completed weekly cycles, newest first, cap 12
    seenTurnIds: [], // ring buffer cap 500
  };
}

export function pushCapped(list, item, maxLen) {
  list.unshift(item);
  if (list.length > maxLen) {
    list.length = maxLen;
  }
}

export function estimateCappedPendingPct(poolBucket, pendingCostUnits, attributedUsedPct = 0) {
  const raw = Math.max(0, Number(pendingCostUnits) || 0) * sanitizeRate(poolBucket?.pctPerCostUnit);
  const windowCap = (poolBucket?.calibratedSamples || 0) > 0 ? 15.0 : 1.0;
  let est = Math.min(raw, windowCap);
  if (typeof poolBucket?.remainingFraction === 'number' && Number.isFinite(poolBucket.remainingFraction)) {
    const totalPoolUsedPct = clampPct((1 - poolBucket.remainingFraction) * 100);
    const maxAllowedTotal = Math.max(attributedUsedPct || 0, totalPoolUsedPct + 2.0);
    est = Math.min(est, Math.max(0, maxAllowedTotal - (attributedUsedPct || 0)));
  }
  return roundPct(est);
}

export function computeBucketResetWindow(poolBucket, policy, bucket, nowMs = Date.now()) {
  const rel = normalizeResetReleasePolicy(policy);
  const mode = policy?.mode || 'shared_pool';
  const cycleResetTime = poolBucket?.cycleResetTime || null;
  const resetMs = cycleResetTime ? Date.parse(cycleResetTime) : NaN;
  const msUntilReset = Number.isFinite(resetMs) ? resetMs - nowMs : null;
  const lastSnapMs = poolBucket?.lastSnapshotAt ? Date.parse(poolBucket.lastSnapshotAt) : NaN;
  const noticeActive =
    rel.noticeHoursBeforeReset > 0 &&
    msUntilReset !== null &&
    msUntilReset > 0 &&
    msUntilReset <= rel.noticeHoursBeforeReset * 3600_000;
  const awaitingPostResetRollover =
    mode === 'shared_pool' &&
    rel.freePoolEnabled &&
    rel.freePoolHoursBeforeReset > 0 &&
    msUntilReset !== null &&
    msUntilReset <= 0 &&
    msUntilReset >= -48 * 3600_000 &&
    (!Number.isFinite(lastSnapMs) || lastSnapMs < resetMs);
  const inFreePoolWindow =
    (mode === 'shared_pool' &&
      rel.freePoolEnabled &&
      rel.freePoolHoursBeforeReset > 0 &&
      msUntilReset !== null &&
      msUntilReset > 0 &&
      msUntilReset <= rel.freePoolHoursBeforeReset * 3600_000) ||
    awaitingPostResetRollover;
  const poolRemainingPct =
    typeof poolBucket?.remainingFraction === 'number' && Number.isFinite(poolBucket.remainingFraction)
      ? roundPct(poolBucket.remainingFraction * 100)
      : null;
  let freePoolRemainingPct = 0;
  if (inFreePoolWindow) {
    if (awaitingPostResetRollover && (poolRemainingPct === null || poolRemainingPct <= 0)) {
      freePoolRemainingPct = 100;
    } else {
      freePoolRemainingPct = poolRemainingPct === null ? null : roundPct(Math.max(0, poolRemainingPct));
    }
  }
  const freePoolActive = inFreePoolWindow && (freePoolRemainingPct === null || freePoolRemainingPct > 0);
  return {
    cycleResetTime,
    msUntilReset,
    noticeHoursBeforeReset: rel.noticeHoursBeforeReset,
    noticeActive,
    freePoolEnabled: rel.freePoolEnabled,
    freePoolHoursBeforeReset: rel.freePoolHoursBeforeReset,
    freePoolIncludeReserveFloor: rel.freePoolIncludeReserveFloor,
    freePoolAllowZeroCapMembers: rel.freePoolAllowZeroCapMembers,
    inFreePoolWindow,
    awaitingPostResetRollover,
    freePoolActive,
    freePoolRemainingPct,
  };
}

export function latchFreePoolWindow(state, bucket, nowIso, preDropRemainingFraction = null) {
  const poolBucket = state.pool?.[bucket];
  if (!poolBucket) return false;
  const nowMs = nowIso ? (Date.parse(nowIso) || Date.now()) : Date.now();
  const win = computeBucketResetWindow(poolBucket, state.policy, bucket, nowMs);
  if (!win.inFreePoolWindow || !poolBucket.cycleResetTime) return false;
  if (poolBucket.freePoolCycleResetTime === poolBucket.cycleResetTime) return false;
  const baseRemFrac =
    typeof preDropRemainingFraction === 'number' && Number.isFinite(preDropRemainingFraction)
      ? preDropRemainingFraction
      : poolBucket.remainingFraction;
  const allocatedPct =
    typeof baseRemFrac === 'number' && Number.isFinite(baseRemFrac)
      ? roundPct(Math.max(0, baseRemFrac * 100))
      : null;
  if (allocatedPct !== null && allocatedPct <= 0) return false;

  poolBucket.freePoolCycleResetTime = poolBucket.cycleResetTime;
  poolBucket.freePoolSnapshotRemainingPct = allocatedPct;
  poolBucket.freePoolUsedPct = 0;
  poolBucket.freePoolEnteredAt = nowIso || new Date(nowMs).toISOString();

  pushCapped(
    state.events,
    {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'free_pool_activated',
      bucket,
      memberId: null,
      allocatedPct,
      message: `🎉 ${BUCKET_LABELS[bucket]} 距离周期重置不足 ${win.freePoolHoursBeforeReset} 小时，已将剩余 ${allocatedPct !== null ? allocatedPct.toFixed(1) + '%' : '可用额度'} 分配至共享自由额度池，全员可使用至周期重置。`,
      timestamp: poolBucket.freePoolEnteredAt,
    },
    100
  );
  return true;
}

export function getMemberEffectiveLimitPct(member, bucket) {
  const base = member?.limits?.[bucket];
  if (base === null || base === undefined || !Number.isFinite(Number(base))) {
    return null;
  }
  const mb = member?.buckets?.[bucket] || {};
  return clampPct(
    Number(base) +
    Number(mb.giftedInPct || 0) -
    Number(mb.giftedOutPct || 0) -
    Number(mb.contributedToFreePoolPct || 0)
  );
}

export function getMemberPersonalUsedPct(state, member, bucket, { extraPendingUnits = 0 } = {}) {
  if ((state.policy?.mode || 'shared_pool') === 'individual') {
    return getMemberEffectiveUsedPct(state, member, bucket);
  }
  const mb = member.buckets?.[bucket] || createEmptyBucketStats();
  const poolBucket = state.pool?.[bucket] || createEmptyPoolBucket();
  const basePersonal = Math.max(0, roundPct((mb.attributedUsedPct || 0) - (mb.freePoolUsedPct || 0)));
  const pendingEst = estimateCappedPendingPct(poolBucket, (mb.pendingCostUnits || 0) + extraPendingUnits, mb.attributedUsedPct || 0);
  return clampPct(basePersonal + pendingEst);
}

export function getContributedFreePoolStatus(state, bucket) {
  const p = state.pool?.[bucket] || {};
  const totalPct = roundPct(p.contributedFreePoolTotalPct || 0);
  const usedPct = roundPct(p.contributedFreePoolUsedPct || 0);
  const rawRemainingPct = Math.max(0, roundPct(totalPct - usedPct));
  const poolRemPct = typeof p.remainingFraction === 'number' && Number.isFinite(p.remainingFraction)
    ? roundPct(p.remainingFraction * 100)
    : null;
  const remainingPct = poolRemPct === null
    ? rawRemainingPct
    : roundPct(Math.min(rawRemainingPct, Math.max(0, poolRemPct)));
  const active = (state.policy?.mode || 'shared_pool') === 'shared_pool' && remainingPct > 0;
  return {
    totalPct,
    usedPct,
    rawRemainingPct,
    remainingPct,
    active,
  };
}

export function getMemberEffectiveUsedPct(state, member, bucket) {
  const b = member.buckets?.[bucket] || createEmptyBucketStats();
  if (state.policy.mode === 'individual') {
    if (typeof b.ownRemainingFraction === 'number' && Number.isFinite(b.ownRemainingFraction)) {
      return clampPct((1 - b.ownRemainingFraction) * 100);
    }
    return clampPct(b.attributedUsedPct || 0);
  }
  const poolBucket = state.pool[bucket] || createEmptyPoolBucket();
  const estimatedPendingPct = estimateCappedPendingPct(poolBucket, b.pendingCostUnits || 0, b.attributedUsedPct || 0);
  return clampPct((b.attributedUsedPct || 0) + estimatedPendingPct);
}

export function sanitizeRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return 1e-7;
  return Math.max(1e-9, Math.min(0.0001, n));
}

export function classifyCycleRollover(
  poolBucket,
  newRemainingFraction,
  newResetTime,
  { nowMs = Date.now(), totalRecordedUsedPct = 0, hasCycleTransfers = false, isConfirmedUpward = false } = {}
) {
  if (typeof newRemainingFraction !== 'number' || !Number.isFinite(newRemainingFraction)) {
    return null;
  }
  const prevResetMs = poolBucket?.cycleResetTime ? Date.parse(poolBucket.cycleResetTime) : NaN;
  const newResetMs = newResetTime ? Date.parse(newResetTime) : NaN;
  const prev = typeof poolBucket?.remainingFraction === 'number' && Number.isFinite(poolBucket.remainingFraction)
    ? poolBucket.remainingFraction
    : null;
  const storedLow = typeof poolBucket?.cycleLowestRemainingFraction === 'number' && Number.isFinite(poolBucket.cycleLowestRemainingFraction)
    ? poolBucket.cycleLowestRemainingFraction
    : null;
  const lowRef = prev !== null && storedLow !== null
    ? Math.min(prev, storedLow)
    : (storedLow !== null ? storedLow : prev);
  const gain = lowRef !== null ? Math.round((newRemainingFraction - lowRef) * 10000) / 10000 : null;

  // 1. Both reset timestamps are present
  if (Number.isFinite(prevResetMs) && Number.isFinite(newResetMs)) {
    if (newResetMs > prevResetMs + 3600_000) {
      return 'scheduled_reset';
    }
    if (Math.abs(newResetMs - prevResetMs) >= 600_000) {
      return 'bonus_reset';
    }
    if (Math.abs(newResetMs - prevResetMs) >= 300_000 && (newRemainingFraction >= 0.995 || (gain !== null && gain >= 0.005))) {
      return 'bonus_reset';
    }
  }

  // 2. Previous reset timestamp exists, new reset timestamp omitted (e.g. proto3 omission at 100%)
  if (Number.isFinite(prevResetMs) && !Number.isFinite(newResetMs) && newRemainingFraction >= 0.995) {
    const prevExpired = Number.isFinite(nowMs) && nowMs >= prevResetMs;
    const hadCycleActivity = (lowRef !== null && lowRef < 0.995) || totalRecordedUsedPct > 0.01 || hasCycleTransfers;
    if (prevExpired || hadCycleActivity) {
      return prevExpired ? 'scheduled_reset' : 'bonus_reset';
    }
  }

  // 3. Upward remaining-fraction jump against lowest recorded fraction in current cycle
  if (gain !== null) {
    if (gain >= 0.10) {
      return 'bonus_reset';
    }
    if (newRemainingFraction >= 0.995 && lowRef <= 0.992) {
      return 'bonus_reset';
    }
    if (newRemainingFraction >= 0.999 && lowRef <= 0.997) {
      return 'bonus_reset';
    }
    if (isConfirmedUpward && gain >= 0.02) {
      return 'bonus_reset';
    }
  }

  // 4. Self-heal already-desynced state (e.g. remainingFraction already bumped to 1.0 without resetting members)
  if (newRemainingFraction >= 0.995 && totalRecordedUsedPct >= 0.5) {
    return 'bonus_reset';
  }
  if (newRemainingFraction >= 0.999 && (totalRecordedUsedPct > 0.05 || hasCycleTransfers)) {
    return 'bonus_reset';
  }

  return null;
}

export function detectCycleRollover(poolBucket, newRemainingFraction, newResetTime, opts = {}) {
  return Boolean(classifyCycleRollover(poolBucket, newRemainingFraction, newResetTime, opts));
}

function scaleMembersToTarget(state, bucket, targetPct) {
  const entries = Object.values(state.members || {})
    .map((m) => {
      const mb = m?.buckets?.[bucket];
      const used = Number(mb?.attributedUsedPct || 0);
      return mb && used > 0 ? { m, mb, used } : null;
    })
    .filter(Boolean);
  const sum = entries.reduce((acc, item) => acc + item.used, 0);
  if (entries.length === 0 || sum <= 0) return;

  const clampedTarget = clampPct(targetPct);
  const factor = clampedTarget / sum;
  let allocated = 0;
  let largest = entries[0];
  for (const item of entries) {
    if (item.used > largest.used) largest = item;
    const nextUsed = clampPct(item.used * factor);
    item.mb.attributedUsedPct = nextUsed;
    if (item.mb.freePoolUsedPct > 0) {
      item.mb.freePoolUsedPct = Math.min(nextUsed, clampPct(item.mb.freePoolUsedPct * factor));
    }
    if (item.mb.arbitratedUsedPct > 0) {
      item.mb.arbitratedUsedPct = Math.min(nextUsed, clampPct(item.mb.arbitratedUsedPct * factor));
    }
    allocated = roundPct(allocated + nextUsed);
  }
  const diff = roundPct(clampedTarget - allocated);
  if (diff !== 0 && largest) {
    const adjusted = clampPct(largest.mb.attributedUsedPct + diff);
    largest.mb.attributedUsedPct = adjusted;
    if (largest.mb.freePoolUsedPct > adjusted) largest.mb.freePoolUsedPct = adjusted;
    if (largest.mb.arbitratedUsedPct > adjusted) largest.mb.arbitratedUsedPct = adjusted;
  }
}

export function rolloverBucketCycle(
  state,
  bucket,
  { newRemainingFraction, newResetTime, nowIso, reportedBy, reason = 'scheduled_reset', postResetEvents = null }
) {
  const poolBucket = state.pool[bucket];
  const prevCycleResetTime = poolBucket.cycleResetTime || null;
  const prevPct = typeof poolBucket.remainingFraction === 'number' && Number.isFinite(poolBucket.remainingFraction)
    ? (poolBucket.remainingFraction * 100).toFixed(1)
    : '未知';
  const newPct = (newRemainingFraction * 100).toFixed(1);
  const archivedMembers = Object.values(state.members).map((m) => {
    const mb = m.buckets?.[bucket] || createEmptyBucketStats();
    return {
      memberId: m.memberId,
      displayName: m.displayName,
      role: m.role,
      attributedUsedPct: roundPct(mb.attributedUsedPct || 0),
      arbitratedUsedPct: roundPct(mb.arbitratedUsedPct || 0),
      freePoolUsedPct: roundPct(mb.freePoolUsedPct || 0),
      contributedToFreePoolPct: roundPct(mb.contributedToFreePoolPct || 0),
      giftedOutPct: roundPct(mb.giftedOutPct || 0),
      giftedInPct: roundPct(mb.giftedInPct || 0),
      pendingCostUnits: Math.round(mb.pendingCostUnits || 0),
      tokens: { ...mb.tokens },
    };
  });

  const cycleSummary = {
    id: `hist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    bucket,
    reason,
    endedAt: nowIso,
    previousCycleResetTime: prevCycleResetTime,
    previousRemainingFraction: poolBucket.remainingFraction,
    newCycleResetTime: newResetTime || null,
    newRemainingFraction,
    unattributedUsedPct: roundPct(poolBucket.unattributedUsedPct || 0),
    contributedFreePoolTotalPct: roundPct(poolBucket.contributedFreePoolTotalPct || 0),
    contributedFreePoolUsedPct: roundPct(poolBucket.contributedFreePoolUsedPct || 0),
    members: archivedMembers,
    triggeredBy: reportedBy || null,
  };
  pushCapped(state.history, cycleSummary, 12);

  // Reset ONLY the rolled-over bucket across all members; keep the other bucket untouched.
  for (const m of Object.values(state.members)) {
    if (!m.buckets) m.buckets = {};
    m.buckets[bucket] = {
      ...createEmptyBucketStats(),
      ownRemainingFraction: m.memberId === reportedBy ? newRemainingFraction : null,
      ownResetTime: newResetTime || null,
    };
  }

  // Re-apply post-reset turn events ONLY for natural scheduled resets so new-cycle usage is not lost.
  if (reason === 'scheduled_reset' && Array.isArray(postResetEvents) && postResetEvents.length > 0) {
    for (const evt of postResetEvents) {
      const m = evt?.memberId ? state.members?.[evt.memberId] : null;
      if (!m) continue;
      if (!m.buckets[bucket]) m.buckets[bucket] = createEmptyBucketStats();
      const mb = m.buckets[bucket];
      mb.tokens.input += Math.max(0, Number(evt.inputTokens) || 0);
      mb.tokens.cacheRead += Math.max(0, Number(evt.cacheReadTokens) || 0);
      mb.tokens.output += Math.max(0, Number(evt.outputTokens) || 0);
      const costUnits = Math.max(0, Number(evt.costUnits) || 0);
      mb.tokens.totalCostUnits += costUnits;
      mb.tokens.turns += 1;
      mb.pendingCostUnits = (mb.pendingCostUnits || 0) + costUnits;
      mb.lastReportedAt = nowIso;
    }
  }

  poolBucket.remainingFraction = newRemainingFraction;
  poolBucket.cycleStartRemainingFraction = 1;
  poolBucket.cycleLowestRemainingFraction = newRemainingFraction;
  poolBucket.lastRawRemainingFraction = newRemainingFraction;
  poolBucket.pendingUpward = null;
  poolBucket.cycleResetTime = newResetTime || null;
  poolBucket.lastRolloverAt = nowIso;
  poolBucket.lastRolloverReason = reason;
  poolBucket.lastCalibratedAt = nowIso;
  poolBucket.lastCalibrationDeltaPct = 0;
  poolBucket.unattributedUsedPct = 0;
  poolBucket.freePoolSnapshotRemainingPct = null;
  poolBucket.freePoolCycleResetTime = null;
  poolBucket.freePoolUsedPct = 0;
  poolBucket.freePoolEnteredAt = null;
  poolBucket.contributedFreePoolTotalPct = 0;
  poolBucket.contributedFreePoolUsedPct = 0;
  poolBucket.lastSnapshotAt = nowIso;
  poolBucket.lastSnapshotBy = reportedBy || null;

  // Anchor calibration to 100% immediately so any already-consumed usage in the new cycle is accounted for.
  calibrateSharedPoolDelta(state, poolBucket, bucket, newRemainingFraction, nowIso, {
    allowPendingAttribution: true,
    allowMemberScaleDown: false,
  });

  if (Array.isArray(state.anomalies)) {
    for (const a of state.anomalies) {
      if (a?.type === 'unattributed_drop' && a.bucket === bucket && !a.resolvedAt) {
        a.resolvedAt = nowIso;
        a.resolvedBy = 'system';
        a.resolution = reason;
      }
    }
  }

  const reporterName = reportedBy && state.members?.[reportedBy]?.displayName
    ? state.members[reportedBy].displayName
    : null;
  const reporterTag = reporterName ? `（由「${reporterName}」同步触发）` : '';
  const resetMemberCount = Object.keys(state.members || {}).length;
  const message = reason === 'bonus_reset'
    ? `${BUCKET_LABELS[bucket]} 检测到非自然重置（官方重置/重置卡手动重置，余量从 ${prevPct}% 变更至 ${newPct}%）${reporterTag}，已归档记录并重置家庭组全部 ${resetMemberCount} 位成员该桶额度。`
    : `${BUCKET_LABELS[bucket]} 已检测到自然周期刷新${reporterTag}，已归档上周记录并自动重置全部 ${resetMemberCount} 位成员该桶额度。`;

  pushCapped(
    state.events,
    {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: reason === 'bonus_reset' ? 'bonus_reset' : 'cycle_rollover',
      reason,
      bucket,
      memberId: reportedBy || null,
      message,
      timestamp: nowIso,
    },
    100
  );

  return {
    bucket,
    reason,
    previousRemainingPct: typeof cycleSummary.previousRemainingFraction === 'number' && Number.isFinite(cycleSummary.previousRemainingFraction)
      ? roundPct(cycleSummary.previousRemainingFraction * 100)
      : null,
    newRemainingPct: roundPct(newRemainingFraction * 100),
    previousCycleResetTime: prevCycleResetTime,
    newCycleResetTime: poolBucket.cycleResetTime,
    resetMemberCount,
  };
}

/**
 * Reconcile an authoritative snapshot (`agy usage --json`) for one bucket against family state.
 * Handles:
 * 1. Independent bucket cycle rollover (anchored strictly to 100%).
 * 2. Monotonic low-watermark protection against upward jitter.
 * 3. Shared pool drop attribution (100% single active member, proportional split for concurrent active members).
 * 4. EMA calibration of pctPerCostUnit.
 * 5. Unattributed pool drop anomaly alerting.
 */
function calibrateSharedPoolDelta(
  state,
  poolBucket,
  bucket,
  effectiveRem,
  nowIso,
  { allowPendingAttribution = false, allowMemberScaleDown = true, scaleDownThreshold = 0.2 } = {}
) {
  poolBucket.cycleStartRemainingFraction = 1;
  const actualCycleUsedPct = clampPct((1 - effectiveRem) * 100);
  const membersSum = Object.values(state.members || {}).reduce(
    (sum, m) => sum + Number(m?.buckets?.[bucket]?.attributedUsedPct || 0),
    0
  );
  const unattrBefore = Number(poolBucket.unattributedUsedPct || 0);
  const recordedTotal = roundPct(membersSum + unattrBefore);
  const drift = roundPct(actualCycleUsedPct - recordedTotal);

  if (drift >= 0.05) {
    if (allowPendingAttribution) {
      const activeMembers = Object.values(state.members || {}).filter(
        (m) => (m.buckets?.[bucket]?.pendingCostUnits || 0) > 0
      );
      const totalPendingCost = activeMembers.reduce(
        (sum, m) => sum + (m.buckets[bucket].pendingCostUnits || 0),
        0
      );
      if (activeMembers.length > 0 && totalPendingCost > 0) {
        let allocated = 0;
        let largestMember = activeMembers[0];
        for (const m of activeMembers) {
          if ((m.buckets[bucket].pendingCostUnits || 0) > (largestMember.buckets[bucket].pendingCostUnits || 0)) {
            largestMember = m;
          }
          const mBucket = m.buckets[bucket];
          const share = mBucket.pendingCostUnits / totalPendingCost;
          const alloc = roundPct(drift * share);
          mBucket.attributedUsedPct = clampPct((mBucket.attributedUsedPct || 0) + alloc);
          allocated = roundPct(allocated + alloc);
          mBucket.pendingCostUnits = 0;
        }
        const residue = roundPct(drift - allocated);
        if (residue !== 0 && largestMember?.buckets?.[bucket]) {
          largestMember.buckets[bucket].attributedUsedPct = clampPct(
            (largestMember.buckets[bucket].attributedUsedPct || 0) + residue
          );
        }
      } else {
        poolBucket.unattributedUsedPct = clampPct(unattrBefore + drift);
      }
    } else {
      poolBucket.unattributedUsedPct = clampPct(unattrBefore + drift);
    }
    poolBucket.lastCalibratedAt = nowIso;
    poolBucket.lastCalibrationDeltaPct = drift;
  } else if (drift <= -0.05) {
    const trimUnattr = Math.min(unattrBefore, Math.abs(drift));
    if (trimUnattr > 0) {
      poolBucket.unattributedUsedPct = clampPct(unattrBefore - trimUnattr);
    }
    const excessMembers = roundPct(membersSum - actualCycleUsedPct);
    if (allowMemberScaleDown && excessMembers >= scaleDownThreshold && membersSum > 0) {
      scaleMembersToTarget(state, bucket, actualCycleUsedPct);
      poolBucket.lastCalibrationDeltaPct = -roundPct(trimUnattr + excessMembers);
    } else if (trimUnattr > 0) {
      poolBucket.lastCalibrationDeltaPct = -roundPct(trimUnattr);
    } else {
      poolBucket.lastCalibrationDeltaPct = 0;
    }
    poolBucket.lastCalibratedAt = nowIso;
  } else {
    poolBucket.lastCalibratedAt = nowIso;
    poolBucket.lastCalibrationDeltaPct = 0;
  }
}

export function reconcileBucketSnapshot(state, member, bucket, snapshotBucket, nowIso, { postResetEvents = null } = {}) {
  if (!snapshotBucket || typeof snapshotBucket !== 'object') return { rolledOver: false, dropPct: 0 };

  const nowMs = nowIso ? (Date.parse(nowIso) || Date.now()) : Date.now();
  const newRem = snapshotBucket.weeklyRemainingFraction;
  const newReset = snapshotBucket.weeklyResetTime || null;
  const poolBucket = state.pool[bucket];

  if (!member.buckets[bucket]) {
    member.buckets[bucket] = createEmptyBucketStats();
  }
  const mb = member.buckets[bucket];

  // Guard against stale out-of-order snapshots from the same member.
  const snapCapturedMs = snapshotBucket.capturedAt ? Date.parse(snapshotBucket.capturedAt) : NaN;
  const prevCapturedMs = mb.lastSnapshotCapturedAt ? Date.parse(mb.lastSnapshotCapturedAt) : NaN;
  if (Number.isFinite(snapCapturedMs) && Number.isFinite(prevCapturedMs) && snapCapturedMs < prevCapturedMs - 2000) {
    return { rolledOver: false, dropPct: 0, ignoredStale: true };
  }

  // Guard against cross-member delayed snapshots in shared_pool mode (>15s older than latest pool capture).
  if (state.policy.mode !== 'individual' && Number.isFinite(snapCapturedMs)) {
    const poolCapturedMs = poolBucket.lastSnapshotCapturedAt ? Date.parse(poolBucket.lastSnapshotCapturedAt) : NaN;
    if (Number.isFinite(poolCapturedMs) && snapCapturedMs < poolCapturedMs - 15_000) {
      return { rolledOver: false, dropPct: 0, ignoredStale: true };
    }
  }

  // Capture previous member values BEFORE mutating so individual mode rollover checks compare properly.
  const prevOwnRem = typeof mb.ownRemainingFraction === 'number' && Number.isFinite(mb.ownRemainingFraction)
    ? mb.ownRemainingFraction
    : null;
  const prevOwnReset = mb.ownResetTime || null;
  const prevOwnLow = typeof mb.cycleLowestRemainingFraction === 'number' && Number.isFinite(mb.cycleLowestRemainingFraction)
    ? mb.cycleLowestRemainingFraction
    : null;

  // Always update member's own reported snapshot & 5h display metrics
  if (typeof newRem === 'number' && Number.isFinite(newRem)) {
    mb.ownRemainingFraction = Math.max(0, Math.min(1, newRem));
  }
  if (newReset) {
    mb.ownResetTime = newReset;
  }
  if (typeof snapshotBucket.fiveHourRemainingFraction === 'number' && Number.isFinite(snapshotBucket.fiveHourRemainingFraction)) {
    const clamped5h = Math.max(0, Math.min(1, snapshotBucket.fiveHourRemainingFraction));
    poolBucket.fiveHourRemainingFraction = clamped5h;
    if (member.role === 'master') {
      poolBucket.masterFiveHourRemainingFraction = clamped5h;
      poolBucket.masterFiveHourSnapshotAt = nowIso;
    }
  }
  if (snapshotBucket.fiveHourResetTime !== undefined) {
    const clean5hReset = snapshotBucket.fiveHourResetTime || null;
    poolBucket.fiveHourResetTime = clean5hReset;
    if (member.role === 'master') {
      poolBucket.masterFiveHourResetTime = clean5hReset;
    }
  }

  if (typeof newRem !== 'number' || !Number.isFinite(newRem)) {
    return { rolledOver: false, dropPct: 0 };
  }
  const clampedNewRem = Math.max(0, Math.min(1, newRem));

  // If in individual mode, we still track pool bucket display info if reported by master or first reporter,
  // without attributing pool drops across other members.
  if (state.policy.mode === 'individual') {
    const indLow = prevOwnRem !== null && prevOwnLow !== null
      ? Math.min(prevOwnRem, prevOwnLow)
      : (prevOwnLow !== null ? prevOwnLow : prevOwnRem);
    const indPending = mb.pendingUpward;
    const indPendingMs = indPending?.lastSeenAt ? Date.parse(indPending.lastSeenAt) : NaN;
    const indPendingFresh = !Number.isFinite(indPendingMs) || (nowMs - indPendingMs <= 15 * 60_000);
    const indDiffCapture = !snapshotBucket.capturedAt || !indPending?.lastCapturedAt || snapshotBucket.capturedAt !== indPending.lastCapturedAt;
    const indConfirmedUpward = Boolean(
      indPending && indPendingFresh && indDiffCapture && indLow !== null && clampedNewRem >= indLow + 0.003
    );
    const indReason = classifyCycleRollover(
      { cycleResetTime: prevOwnReset, remainingFraction: prevOwnRem, cycleLowestRemainingFraction: prevOwnLow },
      clampedNewRem,
      newReset,
      { nowMs, totalRecordedUsedPct: mb.attributedUsedPct || 0, isConfirmedUpward: indConfirmedUpward }
    );
    const rolledOver = Boolean(indReason);
    if (member.role === 'master' || poolBucket.remainingFraction === null) {
      poolBucket.remainingFraction = clampedNewRem;
      poolBucket.cycleResetTime = rolledOver ? (newReset || null) : (newReset || poolBucket.cycleResetTime);
      if (rolledOver) {
        poolBucket.lastRolloverAt = nowIso;
        poolBucket.lastRolloverReason = indReason;
      }
      poolBucket.lastSnapshotAt = nowIso;
      poolBucket.lastSnapshotBy = member.memberId;
      poolBucket.lastSnapshotCapturedAt = snapshotBucket.capturedAt || nowIso;
    }
    mb.ownRemainingFraction = clampedNewRem;
    if (rolledOver) {
      mb.ownResetTime = newReset || null;
      mb.cycleLowestRemainingFraction = clampedNewRem;
      mb.pendingUpward = null;
      mb.tokens = { input: 0, cacheRead: 0, output: 0, totalCostUnits: 0, turns: 0 };
      mb.arbitratedUsedPct = 0;
      mb.freePoolUsedPct = 0;
      mb.contributedToFreePoolPct = 0;
      mb.giftedOutPct = 0;
      mb.giftedInPct = 0;
    } else {
      mb.ownResetTime = newReset || prevOwnReset;
      if (indConfirmedUpward && indLow !== null && clampedNewRem >= indLow + 0.003) {
        mb.cycleLowestRemainingFraction = clampedNewRem;
        mb.pendingUpward = null;
      } else if (indLow !== null && clampedNewRem >= indLow + 0.003) {
        mb.pendingUpward = {
          remainingFraction: clampedNewRem,
          resetTime: newReset,
          firstSeenAt: indPending?.firstSeenAt || nowIso,
          lastSeenAt: nowIso,
          lastCapturedAt: snapshotBucket.capturedAt || null,
          count: (indPending?.count || 0) + 1,
        };
        mb.cycleLowestRemainingFraction = indLow;
      } else {
        mb.pendingUpward = null;
        mb.cycleLowestRemainingFraction = Math.min(prevOwnLow ?? clampedNewRem, clampedNewRem);
      }
    }
    mb.pendingCostUnits = 0;
    mb.attributedUsedPct = clampPct((1 - clampedNewRem) * 100);
    mb.lastReportedAt = nowIso;
    if (Number.isFinite(snapCapturedMs)) {
      mb.lastSnapshotCapturedAt = snapshotBucket.capturedAt;
    }
    return { rolledOver, reason: indReason || undefined, dropPct: 0 };
  }

  // First snapshot ever for this bucket
  if (poolBucket.remainingFraction === null) {
    poolBucket.remainingFraction = clampedNewRem;
    poolBucket.cycleStartRemainingFraction = 1;
    poolBucket.cycleLowestRemainingFraction = clampedNewRem;
    poolBucket.lastRawRemainingFraction = clampedNewRem;
    poolBucket.pendingUpward = null;
    poolBucket.cycleResetTime = newReset || null;
    poolBucket.lastCalibratedAt = nowIso;
    poolBucket.lastCalibrationDeltaPct = 0;
    poolBucket.lastSnapshotAt = nowIso;
    poolBucket.lastSnapshotBy = member.memberId;
    poolBucket.lastSnapshotCapturedAt = snapshotBucket.capturedAt || nowIso;
    if (Number.isFinite(snapCapturedMs)) {
      mb.lastSnapshotCapturedAt = snapshotBucket.capturedAt;
    }

    const initialUsedPct = clampPct((1 - clampedNewRem) * 100);
    if (initialUsedPct > 0) {
      const activeMembers = Object.values(state.members).filter((m) => (m.buckets?.[bucket]?.pendingCostUnits || 0) > 0);
      if (activeMembers.length > 0) {
        const totalPending = activeMembers.reduce((sum, m) => sum + m.buckets[bucket].pendingCostUnits, 0);
        for (const m of activeMembers) {
          const share = m.buckets[bucket].pendingCostUnits / totalPending;
          m.buckets[bucket].attributedUsedPct = roundPct((m.buckets[bucket].attributedUsedPct || 0) + initialUsedPct * share);
          m.buckets[bucket].pendingCostUnits = 0;
        }
      } else {
        poolBucket.unattributedUsedPct = roundPct(initialUsedPct);
      }
    }
    return { rolledOver: false, dropPct: 0 };
  }

  // Subsequent shared_pool snapshots: record raw value and compute monotonic low watermark
  poolBucket.lastRawRemainingFraction = clampedNewRem;
  const storedLow = typeof poolBucket.cycleLowestRemainingFraction === 'number' && Number.isFinite(poolBucket.cycleLowestRemainingFraction)
    ? poolBucket.cycleLowestRemainingFraction
    : null;
  const prevLow = storedLow !== null ? Math.min(poolBucket.remainingFraction, storedLow) : poolBucket.remainingFraction;
  const prevPending = poolBucket.pendingUpward;
  const prevPendingMs = prevPending?.lastSeenAt ? Date.parse(prevPending.lastSeenAt) : NaN;
  const pendingFresh = !Number.isFinite(prevPendingMs) || (nowMs - prevPendingMs <= 15 * 60_000);
  const differentCapture = !snapshotBucket.capturedAt || !prevPending?.lastCapturedAt || snapshotBucket.capturedAt !== prevPending.lastCapturedAt;
  const isConfirmedUpward = Boolean(
    prevPending && pendingFresh && differentCapture && clampedNewRem >= prevLow + 0.003
  );

  // Check weekly cycle rollover or official bonus/gift reset for THIS bucket independently
  const membersUsedSum = Object.values(state.members || {}).reduce(
    (sum, m) => sum + Number(m?.buckets?.[bucket]?.attributedUsedPct || 0),
    0
  );
  const totalRecordedUsedPct = roundPct(membersUsedSum + Number(poolBucket.unattributedUsedPct || 0));
  const hasCycleTransfers =
    Number(poolBucket.contributedFreePoolTotalPct || 0) > 0 ||
    Object.values(state.members || {}).some((m) => {
      const b = m?.buckets?.[bucket];
      return Number(b?.giftedInPct || 0) > 0 || Number(b?.giftedOutPct || 0) > 0 || Number(b?.contributedToFreePoolPct || 0) > 0;
    });
  const rolloverReason = classifyCycleRollover(poolBucket, clampedNewRem, newReset, {
    nowMs,
    totalRecordedUsedPct,
    hasCycleTransfers,
    isConfirmedUpward,
  });
  if (rolloverReason) {
    const detail = rolloverBucketCycle(state, bucket, {
      newRemainingFraction: clampedNewRem,
      newResetTime: newReset,
      nowIso,
      reportedBy: member.memberId,
      reason: rolloverReason,
      postResetEvents: rolloverReason === 'scheduled_reset' ? postResetEvents : null,
    });
    poolBucket.lastSnapshotCapturedAt = snapshotBucket.capturedAt || nowIso;
    if (Number.isFinite(snapCapturedMs)) {
      state.members[member.memberId].buckets[bucket].lastSnapshotCapturedAt = snapshotBucket.capturedAt;
    }
    return { rolledOver: true, reason: rolloverReason, dropPct: 0, detail };
  }

  // Keep resetTime updated when a valid timestamp is reported
  if (newReset && Number.isFinite(Date.parse(newReset))) {
    poolBucket.cycleResetTime = newReset;
  }

  poolBucket.lastSnapshotAt = nowIso;
  poolBucket.lastSnapshotBy = member.memberId;
  poolBucket.lastSnapshotCapturedAt = snapshotBucket.capturedAt || nowIso;
  if (Number.isFinite(snapCapturedMs)) {
    mb.lastSnapshotCapturedAt = snapshotBucket.capturedAt;
  }

  // Monotonic low-watermark guard: ignore temporary upward bounces so they never inflate members or erode unattributed.
  if (clampedNewRem >= prevLow - 0.000001) {
    const upwardGain = Math.round((clampedNewRem - prevLow) * 10000) / 10000;
    if (isConfirmedUpward && upwardGain >= 0.003) {
      // Confirmed permanent small upward correction (0.3%..2%): re-anchor watermark and scale members proportionally.
      poolBucket.remainingFraction = clampedNewRem;
      poolBucket.cycleLowestRemainingFraction = clampedNewRem;
      poolBucket.pendingUpward = null;
      latchFreePoolWindow(state, bucket, nowIso, clampedNewRem);
      calibrateSharedPoolDelta(state, poolBucket, bucket, clampedNewRem, nowIso, {
        allowPendingAttribution: true,
        allowMemberScaleDown: true,
        scaleDownThreshold: 0.05,
      });
    } else if (upwardGain >= 0.003) {
      // First-frame upward bounce: hold low watermark until next independent snapshot confirms.
      poolBucket.pendingUpward = {
        remainingFraction: clampedNewRem,
        resetTime: newReset,
        firstSeenAt: prevPending?.firstSeenAt || nowIso,
        lastSeenAt: nowIso,
        lastCapturedAt: snapshotBucket.capturedAt || null,
        count: (prevPending?.count || 0) + 1,
        reportedBy: member.memberId,
      };
      poolBucket.remainingFraction = prevLow;
      poolBucket.cycleLowestRemainingFraction = prevLow;
      latchFreePoolWindow(state, bucket, nowIso, prevLow);
      calibrateSharedPoolDelta(state, poolBucket, bucket, prevLow, nowIso, {
        allowPendingAttribution: true,
        allowMemberScaleDown: true,
      });
    } else {
      // Flat or pulled back to low watermark: cancel any pending upward candidate.
      poolBucket.pendingUpward = null;
      poolBucket.remainingFraction = prevLow;
      poolBucket.cycleLowestRemainingFraction = prevLow;
      latchFreePoolWindow(state, bucket, nowIso, prevLow);
      calibrateSharedPoolDelta(state, poolBucket, bucket, prevLow, nowIso, {
        allowPendingAttribution: true,
        allowMemberScaleDown: true,
      });
    }
    for (const m of Object.values(state.members)) {
      const mBucket = m.buckets?.[bucket];
      if (!mBucket || !(mBucket.pendingCostUnits > 0)) continue;
      if (m.memberId === member.memberId) {
        mBucket.pendingCostUnits = 0;
        continue;
      }
      const repMs = mBucket.lastReportedAt ? Date.parse(mBucket.lastReportedAt) : NaN;
      if (Number.isFinite(nowMs) && Number.isFinite(repMs) && nowMs - repMs >= 300_000) {
        mBucket.pendingCostUnits = 0;
      }
    }
    return { rolledOver: false, dropPct: 0, pendingUpwardActive: Boolean(poolBucket.pendingUpward) };
  }

  // Genuine drop strictly below the cycle low watermark
  poolBucket.pendingUpward = null;
  const dropPct = roundPct((prevLow - clampedNewRem) * 100);
  latchFreePoolWindow(state, bucket, nowIso, prevLow);
  const postWin = computeBucketResetWindow({ ...poolBucket, remainingFraction: prevLow }, state.policy, bucket, nowMs);
  poolBucket.remainingFraction = clampedNewRem;
  poolBucket.cycleLowestRemainingFraction = clampedNewRem;
  if (postWin.freePoolActive) {
    poolBucket.freePoolUsedPct = roundPct((poolBucket.freePoolUsedPct || 0) + dropPct);
  }

  // Gather active members with pending weighted cost units in this bucket
  const activeMembers = Object.values(state.members).filter((m) => (m.buckets?.[bucket]?.pendingCostUnits || 0) > 0);
  const totalPendingCost = activeMembers.reduce((sum, m) => sum + (m.buckets[bucket].pendingCostUnits || 0), 0);

  if (activeMembers.length > 0 && totalPendingCost > 0) {
    // 100% if single active member; proportional split by weighted cost units if multiple concurrent
    if (postWin.freePoolActive) {
      for (const m of activeMembers) {
        const mBucket = m.buckets[bucket];
        const share = mBucket.pendingCostUnits / totalPendingCost;
        const alloc = roundPct(dropPct * share);
        mBucket.attributedUsedPct = clampPct((mBucket.attributedUsedPct || 0) + alloc);
        mBucket.freePoolUsedPct = clampPct((mBucket.freePoolUsedPct || 0) + alloc);
        mBucket.pendingCostUnits = 0;
      }
    } else {
      const contributedRem = Math.max(
        0,
        roundPct((poolBucket.contributedFreePoolTotalPct || 0) - (poolBucket.contributedFreePoolUsedPct || 0))
      );
      const pendingPlan = activeMembers.map((m) => {
        const mBucket = m.buckets[bucket];
        const share = mBucket.pendingCostUnits / totalPendingCost;
        const alloc = roundPct(dropPct * share);
        const effLim = getMemberEffectiveLimitPct(m, bucket);
        const personalBefore = Math.max(0, roundPct((mBucket.attributedUsedPct || 0) - (mBucket.freePoolUsedPct || 0)));
        const headroom = effLim !== null ? Math.max(0, roundPct(effLim - personalBefore)) : null;
        const overflow = (effLim !== null && contributedRem > 0)
          ? Math.max(0, roundPct(alloc - headroom))
          : 0;
        return { m, mBucket, alloc, overflow };
      });
      const totalOverflow = roundPct(pendingPlan.reduce((sum, item) => sum + item.overflow, 0));
      for (const { mBucket, alloc, overflow } of pendingPlan) {
        mBucket.attributedUsedPct = clampPct((mBucket.attributedUsedPct || 0) + alloc);
        if (overflow > 0 && contributedRem > 0 && totalOverflow > 0) {
          const fromFree = totalOverflow <= contributedRem
            ? overflow
            : roundPct(contributedRem * (overflow / totalOverflow));
          mBucket.freePoolUsedPct = clampPct((mBucket.freePoolUsedPct || 0) + fromFree);
          poolBucket.contributedFreePoolUsedPct = clampPct((poolBucket.contributedFreePoolUsedPct || 0) + fromFree);
        }
        mBucket.pendingCostUnits = 0;
      }
    }

    // Calibrate EMA pctPerCostUnit for optimistic between-snapshot estimation
    const observedRate = dropPct / totalPendingCost;
    if (Number.isFinite(observedRate) && observedRate > 0) {
      const clampedObs = Math.max(1e-9, Math.min(1.0, observedRate));
      const prevRate = sanitizeRate(poolBucket.pctPerCostUnit);
      const alpha = poolBucket.calibratedSamples < 3 ? 0.5 : 0.25;
      poolBucket.pctPerCostUnit = sanitizeRate(prevRate * (1 - alpha) + clampedObs * alpha);
      poolBucket.calibratedSamples = (poolBucket.calibratedSamples || 0) + 1;
    }
  } else {
    // No active member reported pending cost units
    poolBucket.unattributedUsedPct = clampPct((poolBucket.unattributedUsedPct || 0) + dropPct);
    if (dropPct >= 0.5) {
      pushCapped(
        state.anomalies,
        {
          id: `anom_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          type: 'unattributed_drop',
          bucket,
          dropPct,
          remainingPct: roundPct(clampedNewRem * 100),
          detectedBy: member.displayName || member.memberId,
          message: `${BUCKET_LABELS[bucket]} 共享池无归因下降 ${dropPct.toFixed(2)}%（剩余 ${(clampedNewRem * 100).toFixed(1)}%），可能有成员未上报、离线使用或绕过插件。`,
          timestamp: nowIso,
        },
        50
      );
      pushCapped(
        state.events,
        {
          id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          type: 'anomaly',
          bucket,
          memberId: member.memberId,
          message: `检测到 ${BUCKET_LABELS[bucket]} 无归因消耗 ${dropPct.toFixed(2)}%`,
          timestamp: nowIso,
        },
        100
      );
    }
  }

  calibrateSharedPoolDelta(state, poolBucket, bucket, clampedNewRem, nowIso, {
    allowPendingAttribution: false,
    allowMemberScaleDown: true,
  });

  return { rolledOver: false, dropPct };
}

/**
 * Undo the most recent same-cycle erroneous bonus_reset for a bucket and restore/reconcile member usage.
 */
export function undoLastBonusRollover(
  state,
  caller,
  { bucket, rescaleToActual = true, nowIso } = {}
) {
  if ((state.policy?.mode || 'shared_pool') !== 'shared_pool') {
    return {
      ok: false,
      status: 400,
      code: 'UNDO_SHARED_POOL_ONLY',
      error: '仅共享家庭周额度池模式（shared_pool）支持撤销误重置并重新校准。',
    };
  }
  const targetBucket = parseStrictBucket(bucket);
  if (!targetBucket) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUCKET',
      error: '请指定有效的额度桶（gemini 或 thirdParty）。',
    };
  }
  const poolBucket = state.pool?.[targetBucket];
  if (!poolBucket) {
    return {
      ok: false,
      status: 404,
      code: 'BUCKET_NOT_FOUND',
      error: '未找到指定额度桶状态。',
    };
  }
  const latest = Array.isArray(state.history)
    ? state.history.find((h) => h?.bucket === targetBucket && !h?.undoneAt)
    : null;
  if (
    !latest ||
    latest.reason !== 'bonus_reset' ||
    !latest.previousCycleResetTime ||
    !poolBucket.cycleResetTime ||
    latest.previousCycleResetTime !== poolBucket.cycleResetTime
  ) {
    return {
      ok: false,
      status: 400,
      code: 'NO_UNDOABLE_ROLLOVER',
      error: `${BUCKET_LABELS[targetBucket]} 当前没有可撤销的同周期非自然重置记录。`,
    };
  }

  const effectiveNowIso = nowIso || new Date().toISOString();
  let restoredMembersCount = 0;
  for (const archived of latest.members || []) {
    const m = state.members?.[archived.memberId];
    if (!m) {
      poolBucket.unattributedUsedPct = clampPct(
        (poolBucket.unattributedUsedPct || 0) + Number(archived.attributedUsedPct || 0)
      );
      continue;
    }
    if (!m.buckets) m.buckets = {};
    if (!m.buckets[targetBucket]) m.buckets[targetBucket] = createEmptyBucketStats();
    const mb = m.buckets[targetBucket];
    mb.attributedUsedPct = clampPct((mb.attributedUsedPct || 0) + Number(archived.attributedUsedPct || 0));
    mb.arbitratedUsedPct = clampPct((mb.arbitratedUsedPct || 0) + Number(archived.arbitratedUsedPct || 0));
    mb.freePoolUsedPct = clampPct((mb.freePoolUsedPct || 0) + Number(archived.freePoolUsedPct || 0));
    mb.contributedToFreePoolPct = roundPct((mb.contributedToFreePoolPct || 0) + Number(archived.contributedToFreePoolPct || 0));
    mb.giftedOutPct = roundPct((mb.giftedOutPct || 0) + Number(archived.giftedOutPct || 0));
    mb.giftedInPct = roundPct((mb.giftedInPct || 0) + Number(archived.giftedInPct || 0));
    if (!mb.tokens) mb.tokens = { input: 0, cacheRead: 0, output: 0, totalCostUnits: 0, turns: 0 };
    mb.tokens.input += Number(archived.tokens?.input || 0);
    mb.tokens.cacheRead += Number(archived.tokens?.cacheRead || 0);
    mb.tokens.output += Number(archived.tokens?.output || 0);
    mb.tokens.totalCostUnits += Number(archived.tokens?.totalCostUnits || 0);
    mb.tokens.turns += Number(archived.tokens?.turns || 0);
    restoredMembersCount += 1;
  }

  poolBucket.unattributedUsedPct = clampPct(
    (poolBucket.unattributedUsedPct || 0) + Number(latest.unattributedUsedPct || 0)
  );
  poolBucket.cycleStartRemainingFraction = 1;
  poolBucket.pendingUpward = null;
  const rem = typeof poolBucket.remainingFraction === 'number' && Number.isFinite(poolBucket.remainingFraction)
    ? poolBucket.remainingFraction
    : 1;
  const low = typeof poolBucket.cycleLowestRemainingFraction === 'number' && Number.isFinite(poolBucket.cycleLowestRemainingFraction)
    ? poolBucket.cycleLowestRemainingFraction
    : rem;
  const effectiveRem = Math.min(rem, low);
  poolBucket.remainingFraction = effectiveRem;
  poolBucket.cycleLowestRemainingFraction = effectiveRem;

  const actualUsedPct = clampPct((1 - effectiveRem) * 100);
  const beforeMembersSum = roundPct(
    Object.values(state.members || {}).reduce(
      (sum, m) => sum + Number(m?.buckets?.[targetBucket]?.attributedUsedPct || 0),
      0
    )
  );

  let resolvedAnomalies = 0;
  const endedMs = latest.endedAt ? Date.parse(latest.endedAt) : NaN;
  if (Array.isArray(state.anomalies)) {
    for (const a of state.anomalies) {
      if (a?.type === 'unattributed_drop' && a.bucket === targetBucket && !a.resolvedAt) {
        const aMs = a.timestamp ? Date.parse(a.timestamp) : NaN;
        if (!Number.isFinite(endedMs) || !Number.isFinite(aMs) || aMs >= endedMs) {
          a.resolvedAt = effectiveNowIso;
          a.resolvedBy = caller.displayName || caller.memberId;
          a.resolution = 'rollover_undone';
          resolvedAnomalies += 1;
        }
      }
    }
  }

  if (rescaleToActual) {
    if (beforeMembersSum > actualUsedPct) {
      poolBucket.unattributedUsedPct = 0;
    }
    calibrateSharedPoolDelta(state, poolBucket, targetBucket, effectiveRem, effectiveNowIso, {
      allowPendingAttribution: false,
      allowMemberScaleDown: true,
      scaleDownThreshold: 0.05,
    });
  }

  const afterMembersSum = roundPct(
    Object.values(state.members || {}).reduce(
      (sum, m) => sum + Number(m?.buckets?.[targetBucket]?.attributedUsedPct || 0),
      0
    )
  );

  latest.undoneAt = effectiveNowIso;
  latest.undoneBy = caller.displayName || caller.memberId;

  pushCapped(
    state.events,
    {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'rollover_undone',
      bucket: targetBucket,
      memberId: caller.memberId,
      restoredMembersCount,
      actualUsedPct,
      beforeMembersSum,
      afterMembersSum,
      unattributedUsedPct: roundPct(poolBucket.unattributedUsedPct || 0),
      message: `母号「${caller.displayName}」撤销了 ${BUCKET_LABELS[targetBucket]} 的同周期误重置，已合并 ${restoredMembersCount} 位成员记录并校准至真实已用 ${actualUsedPct.toFixed(2)}%（成员合计 ${beforeMembersSum.toFixed(2)}% → ${afterMembersSum.toFixed(2)}%，未归因 ${roundPct(poolBucket.unattributedUsedPct || 0).toFixed(2)}%）。`,
      timestamp: effectiveNowIso,
    },
    100
  );

  return {
    ok: true,
    undo: {
      bucket: targetBucket,
      restoredMembersCount,
      actualUsedPct,
      beforeMembersSum,
      afterMembersSum,
      unattributedUsedPct: roundPct(poolBucket.unattributedUsedPct || 0),
      resolvedAnomalies,
      timestamp: effectiveNowIso,
    },
  };
}

export function formatResetTime(iso) {
  if (!iso) return '未知';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export function parseStrictBucket(input) {
  const s = String(input ?? '').trim().toLowerCase();
  if (s === 'gemini') return 'gemini';
  if (s === 'thirdparty' || s === 'third_party' || s === '3p') return 'thirdParty';
  return null;
}

function fmtTrimPct(val) {
  return Number(val).toFixed(2).replace(/\.?0+$/, '');
}

/**
 * Manually arbitrate unattributed shared-pool quota and distribute it evenly across target members.
 * Uses integer centi-percent (0.01%) arithmetic to guarantee exact conservation.
 */
export function arbitrateUnattributedQuota(
  state,
  caller,
  { bucket, amountPct, memberIds, includeMaster = true, note = '', nowIso } = {}
) {
  if ((state.policy?.mode || 'shared_pool') !== 'shared_pool') {
    return {
      ok: false,
      status: 400,
      code: 'ARBITRATION_SHARED_POOL_ONLY',
      error: '仅共享家庭周额度池模式（shared_pool）支持未归因额度仲裁平摊。',
    };
  }

  const targetBucket = parseStrictBucket(bucket);
  if (!targetBucket) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUCKET',
      error: '请指定有效的额度桶（gemini 或 thirdParty）。',
    };
  }

  const poolBucket = state.pool?.[targetBucket];
  const availableCenti = Math.max(0, Math.round(Number(poolBucket?.unattributedUsedPct || 0) * 100));
  if (availableCenti <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'NO_UNATTRIBUTED_QUOTA',
      error: `${BUCKET_LABELS[targetBucket]} 当前没有可仲裁的未归因额度。`,
    };
  }

  let requestedCenti;
  if (amountPct === undefined || amountPct === null || amountPct === '') {
    requestedCenti = availableCenti;
  } else {
    const n = Number(amountPct);
    if (!Number.isFinite(n) || n <= 0) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_AMOUNT',
        error: '仲裁额度必须为大于 0 的有效数值。',
      };
    }
    const roundedCenti = Math.round(n * 100);
    if (roundedCenti <= 0) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_AMOUNT',
        error: '仲裁额度不能小于 0.01%。',
      };
    }
    if (roundedCenti > availableCenti) {
      return {
        ok: false,
        status: 400,
        code: 'AMOUNT_EXCEEDS_UNATTRIBUTED',
        error: `仲裁额度（${fmtTrimPct(roundedCenti / 100)}%）超过当前未归因总额（${fmtTrimPct(availableCenti / 100)}%）。`,
      };
    }
    requestedCenti = roundedCenti;
  }

  let targets;
  if (memberIds !== undefined && memberIds !== null) {
    if (!Array.isArray(memberIds)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_MEMBER_IDS',
        error: 'memberIds 必须为成员 ID 数组。',
      };
    }
    const seen = new Set();
    const uniqueIds = [];
    for (const raw of memberIds) {
      const id = String(raw ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueIds.push(id);
    }
    if (uniqueIds.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_TARGET_MEMBERS',
        error: '请至少选择 1 位家庭组成员参与平摊。',
      };
    }
    for (const id of uniqueIds) {
      if (!state.members?.[id]) {
        return {
          ok: false,
          status: 404,
          code: 'MEMBER_NOT_FOUND',
          error: `未找到指定成员：${id}`,
        };
      }
    }
    targets = uniqueIds.map((id) => state.members[id]);
  } else {
    const allMembers = Object.values(state.members || {});
    const useIncludeMaster = includeMaster === undefined ? true : Boolean(includeMaster);
    targets = useIncludeMaster ? allMembers : allMembers.filter((m) => m.role !== 'master');
    if (targets.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_TARGET_MEMBERS',
        error: '当前没有可参与平摊的家庭组成员。',
      };
    }
  }

  const count = targets.length;
  const baseCenti = Math.floor(requestedCenti / count);
  const remCenti = requestedCenti - baseCenti * count;
  const allocations = [];

  for (let i = 0; i < count; i++) {
    const m = targets[i];
    const shareCenti = baseCenti + (i < remCenti ? 1 : 0);
    const sharePct = shareCenti / 100;
    if (!m.buckets) m.buckets = {};
    if (!m.buckets[targetBucket]) {
      m.buckets[targetBucket] = createEmptyBucketStats();
    }
    const mb = m.buckets[targetBucket];
    const beforePct = roundPct(mb.attributedUsedPct || 0);
    const afterPct = clampPct(beforePct + sharePct);
    mb.attributedUsedPct = afterPct;
    mb.arbitratedUsedPct = clampPct((mb.arbitratedUsedPct || 0) + sharePct);
    allocations.push({
      memberId: m.memberId,
      displayName: m.displayName,
      role: m.role,
      sharePct,
      beforePct,
      afterPct,
    });
  }

  const distributedPct = requestedCenti / 100;
  const prevUnattributedPct = availableCenti / 100;
  const remainingCenti = Math.max(0, availableCenti - requestedCenti);
  poolBucket.unattributedUsedPct = remainingCenti / 100;

  const effectiveNowIso = nowIso || new Date().toISOString();
  let resolvedAnomalies = 0;
  if (remainingCenti === 0 && Array.isArray(state.anomalies)) {
    for (const a of state.anomalies) {
      if (a?.type === 'unattributed_drop' && a.bucket === targetBucket && !a.resolvedAt) {
        a.resolvedAt = effectiveNowIso;
        a.resolvedBy = caller.displayName || caller.memberId;
        a.resolution = 'arbitrated';
        resolvedAnomalies += 1;
      }
    }
  }

  const cleanNote = String(note || '').trim().slice(0, 120);
  const allocSummary = allocations.map((a) => `${a.displayName}+${a.sharePct.toFixed(2)}%`).join('、');
  pushCapped(
    state.events,
    {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'quota_arbitrated',
      bucket: targetBucket,
      memberId: caller.memberId,
      amountPct: distributedPct,
      previousUnattributedPct: prevUnattributedPct,
      remainingUnattributedPct: poolBucket.unattributedUsedPct,
      allocations,
      note: cleanNote,
      message: `母号「${caller.displayName}」仲裁平摊 ${BUCKET_LABELS[targetBucket]} 未归因额度 ${distributedPct.toFixed(2)}% 给 ${allocations.length} 位成员（${allocSummary}），剩余未归因 ${poolBucket.unattributedUsedPct.toFixed(2)}%${cleanNote ? `；备注：${cleanNote}` : ''}。`,
      timestamp: effectiveNowIso,
    },
    100
  );

  return {
    ok: true,
    arbitration: {
      bucket: targetBucket,
      distributedPct,
      previousUnattributedPct: prevUnattributedPct,
      remainingUnattributedPct: poolBucket.unattributedUsedPct,
      memberCount: allocations.length,
      allocations,
      resolvedAnomalies,
      note: cleanNote,
      timestamp: effectiveNowIso,
    },
  };
}

/**
 * Allow a member (or Master) in shared_pool mode to contribute an adjustable portion
 * of their current remaining weekly quota to the Shared Free Quota Pool or directly gift
 * it to another family member for the current weekly cycle.
 */
export function contributeQuota(
  state,
  caller,
  { bucket, targetType, targetMemberId, amountPct, note = '', nowIso } = {}
) {
  if ((state.policy?.mode || 'shared_pool') !== 'shared_pool') {
    return {
      ok: false,
      status: 400,
      code: 'CONTRIBUTE_SHARED_POOL_ONLY',
      error: '仅共享家庭周额度池模式（shared_pool）支持贡献或赠予剩余额度。',
    };
  }
  if (caller.paused) {
    return {
      ok: false,
      status: 403,
      code: 'MEMBER_PAUSED',
      error: '您的账号当前处于暂停状态，无法转出或贡献额度。',
    };
  }

  const targetBucket = parseStrictBucket(bucket);
  if (!targetBucket) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUCKET',
      error: '请指定有效的额度桶（gemini 或 thirdParty）。',
    };
  }

  if (targetType !== 'free_pool' && targetType !== 'member') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TARGET_TYPE',
      error: '请指定有效的去向（free_pool 或 member）。',
    };
  }

  const n = Number(amountPct);
  if (!Number.isFinite(n) || n <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AMOUNT',
      error: '转出额度必须为大于 0 的有效数值。',
    };
  }
  const requestedCenti = Math.round(n * 100);
  if (requestedCenti < 1) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AMOUNT',
      error: '转出额度不能小于 0.01%。',
    };
  }

  if (!caller.buckets) caller.buckets = {};
  if (!caller.buckets[targetBucket]) caller.buckets[targetBucket] = createEmptyBucketStats();
  const poolBucket = state.pool[targetBucket] || createEmptyPoolBucket();
  const poolRemPct = typeof poolBucket.remainingFraction === 'number' && Number.isFinite(poolBucket.remainingFraction)
    ? roundPct(poolBucket.remainingFraction * 100)
    : null;
  const alreadyContributedRaw = Math.max(
    0,
    roundPct((poolBucket.contributedFreePoolTotalPct || 0) - (poolBucket.contributedFreePoolUsedPct || 0))
  );
  const effLim = getMemberEffectiveLimitPct(caller, targetBucket);
  let maxPct;
  if (effLim !== null) {
    const personalUsed = getMemberPersonalUsedPct(state, caller, targetBucket);
    const personalRem = Math.max(0, roundPct(effLim - personalUsed));
    maxPct = targetType === 'free_pool' && poolRemPct !== null
      ? Math.max(0, Math.min(personalRem, roundPct(poolRemPct - alreadyContributedRaw)))
      : personalRem;
  } else if (caller.role === 'master') {
    const basePool = poolRemPct !== null ? poolRemPct : 100;
    maxPct = targetType === 'free_pool'
      ? Math.max(0, roundPct(basePool - alreadyContributedRaw))
      : Math.max(0, basePool);
  } else {
    return {
      ok: false,
      status: 400,
      code: 'UNLIMITED_MEMBER_CANNOT_CONTRIBUTE',
      error: '您的该额度桶当前为不限额度，没有固定个人剩余额度可定量转出。如需调整请联系母号。',
    };
  }

  const availableCenti = Math.max(0, Math.round(maxPct * 100));
  if (availableCenti <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'NO_REMAINING_QUOTA',
      error: `${BUCKET_LABELS[targetBucket]} 当前没有可转出的剩余额度。`,
    };
  }
  if (requestedCenti > availableCenti) {
    return {
      ok: false,
      status: 400,
      code: 'AMOUNT_EXCEEDS_REMAINING',
      error: `转出额度（${fmtTrimPct(requestedCenti / 100)}%）超过当前可转出剩余额度（${fmtTrimPct(availableCenti / 100)}%）。`,
    };
  }

  let target = null;
  if (targetType === 'member') {
    const targetId = String(targetMemberId || '').trim();
    if (!targetId) {
      return {
        ok: false,
        status: 400,
        code: 'TARGET_MEMBER_REQUIRED',
        error: '请选择要赠予的家庭成员。',
      };
    }
    if (targetId === caller.memberId) {
      return {
        ok: false,
        status: 400,
        code: 'CANNOT_GIFT_SELF',
        error: '不能将额度赠予给自己。',
      };
    }
    target = state.members?.[targetId];
    if (!target) {
      return {
        ok: false,
        status: 404,
        code: 'MEMBER_NOT_FOUND',
        error: `未找到指定成员：${targetId}`,
      };
    }
    if (target.paused) {
      return {
        ok: false,
        status: 400,
        code: 'TARGET_MEMBER_PAUSED',
        error: `目标成员「${target.displayName}」当前处于暂停状态，无法接收赠予额度。`,
      };
    }
    const rel = normalizeResetReleasePolicy(state.policy);
    if (
      caller.role !== 'master' &&
      target.limits?.[targetBucket] === 0 &&
      Number(target.buckets?.[targetBucket]?.giftedInPct || 0) === 0 &&
      !rel.freePoolAllowZeroCapMembers
    ) {
      return {
        ok: false,
        status: 403,
        code: 'TARGET_BUCKET_FORBIDDEN',
        error: `母号当前已禁止向 0% 上限成员赠予 ${BUCKET_LABELS[targetBucket]}。`,
      };
    }
    const targetEffLim = getMemberEffectiveLimitPct(target, targetBucket);
    if (targetEffLim !== null) {
      const headroomCenti = Math.max(0, Math.round((100 - targetEffLim) * 100));
      if (requestedCenti > headroomCenti) {
        return {
          ok: false,
          status: 400,
          code: 'RECIPIENT_LIMIT_EXCEEDED',
          error: `目标成员「${target.displayName}」当前有效上限为 ${fmtTrimPct(targetEffLim)}%，最多只能再接收 ${fmtTrimPct(headroomCenti / 100)}%（上限不超过 100%）。`,
        };
      }
    }
  }

  const amount = requestedCenti / 100;
  const effectiveNowIso = nowIso || new Date().toISOString();
  const cleanNote = String(note || '').trim().slice(0, 120);
  const donorBeforeLimit = effLim;
  let donorAfterLimit = effLim;
  let targetBeforeLimit = null;
  let targetAfterLimit = null;

  if (targetType === 'free_pool') {
    caller.buckets[targetBucket].contributedToFreePoolPct = roundPct(
      (caller.buckets[targetBucket].contributedToFreePoolPct || 0) + amount
    );
    poolBucket.contributedFreePoolTotalPct = clampPct((poolBucket.contributedFreePoolTotalPct || 0) + amount);
    donorAfterLimit = getMemberEffectiveLimitPct(caller, targetBucket);
  } else {
    if (!target.buckets) target.buckets = {};
    if (!target.buckets[targetBucket]) target.buckets[targetBucket] = createEmptyBucketStats();
    targetBeforeLimit = getMemberEffectiveLimitPct(target, targetBucket);
    caller.buckets[targetBucket].giftedOutPct = roundPct((caller.buckets[targetBucket].giftedOutPct || 0) + amount);
    target.buckets[targetBucket].giftedInPct = roundPct((target.buckets[targetBucket].giftedInPct || 0) + amount);
    donorAfterLimit = getMemberEffectiveLimitPct(caller, targetBucket);
    targetAfterLimit = getMemberEffectiveLimitPct(target, targetBucket);
  }

  const contribId = `ctb_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const contribution = {
    id: contribId,
    bucket: targetBucket,
    targetType,
    amountPct: amount,
    fromMemberId: caller.memberId,
    fromDisplayName: caller.displayName,
    toMemberId: target ? target.memberId : null,
    toDisplayName: target ? target.displayName : '共享自由额度池',
    donorBeforeLimit,
    donorAfterLimit,
    targetBeforeLimit,
    targetAfterLimit,
    note: cleanNote,
    timestamp: effectiveNowIso,
  };

  if (!Array.isArray(state.contributions)) state.contributions = [];
  pushCapped(state.contributions, contribution, 50);

  const eventMessage = targetType === 'free_pool'
    ? `成员「${caller.displayName}」向共享自由额度池贡献了 ${BUCKET_LABELS[targetBucket]} ${amount.toFixed(2)}%${cleanNote ? `（备注：${cleanNote}）` : ''}。`
    : `成员「${caller.displayName}」将 ${BUCKET_LABELS[targetBucket]} ${amount.toFixed(2)}% 赠予给「${target.displayName}」${cleanNote ? `（备注：${cleanNote}）` : ''}。`;

  pushCapped(
    state.events,
    {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'quota_contributed',
      bucket: targetBucket,
      targetType,
      memberId: caller.memberId,
      targetMemberId: target ? target.memberId : null,
      amountPct: amount,
      note: cleanNote,
      message: eventMessage,
      timestamp: effectiveNowIso,
    },
    100
  );

  return { ok: true, contribution };
}

export function evaluateMemberDecision(
  state,
  member,
  { modelName, bucket, nowIso, offlinePendingByBucket, clientVersion, env } = {}
) {
  const effectiveNowIso = nowIso || new Date().toISOString();
  const nowMs = Date.parse(effectiveNowIso) || Date.now();
  const policy = state.policy || DEFAULT_POLICY;
  const updatePolicy = normalizeUpdatePolicy(policy, env);
  const effectiveClientVersion = clientVersion || member.clientVersion || '0.0.0';
  const updateRequired = isVersionOutdated(effectiveClientVersion, updatePolicy);
  const blockedBuckets = [];
  const bucketDetails = {};

  for (const b of BUCKETS) {
    const poolBucket = state.pool[b] || createEmptyPoolBucket();
    const mb = member.buckets?.[b] || createEmptyBucketStats();
    const extraUnits = Number(offlinePendingByBucket?.[b]?.costUnits || 0);
    const pendingEst = policy.mode === 'individual'
      ? 0
      : estimateCappedPendingPct(poolBucket, (mb.pendingCostUnits || 0) + extraUnits, mb.attributedUsedPct || 0);
    const totalUsedPct = policy.mode === 'individual'
      ? getMemberEffectiveUsedPct(state, member, b)
      : clampPct((mb.attributedUsedPct || 0) + pendingEst);
    const baseLimitPct = member.limits?.[b] === undefined ? null : member.limits[b];
    const effLim = getMemberEffectiveLimitPct(member, b);
    const basePersonal = Math.max(0, roundPct((mb.attributedUsedPct || 0) - (mb.freePoolUsedPct || 0)));
    const personalHeadroom = effLim !== null ? Math.max(0, roundPct(effLim - basePersonal)) : null;
    const personalUsedPct = policy.mode === 'individual'
      ? totalUsedPct
      : (effLim !== null
          ? clampPct(basePersonal + Math.min(pendingEst, personalHeadroom))
          : clampPct(basePersonal + pendingEst));
    const pendingOverflow = policy.mode !== 'individual' && effLim !== null
      ? Math.max(0, roundPct(pendingEst - personalHeadroom))
      : 0;
    const remainingPersonalPct = effLim !== null ? roundPct(Math.max(0, effLim - personalUsedPct)) : null;
    const poolRemainingPct = typeof poolBucket.remainingFraction === 'number'
      ? roundPct(poolBucket.remainingFraction * 100)
      : null;
    const reserveFloorPct = 0;
    const win = computeBucketResetWindow(poolBucket, policy, b, nowMs);
    const contribFp = getContributedFreePoolStatus(state, b);
    const contribAvailAfterPending = Math.max(0, roundPct(contribFp.remainingPct - pendingOverflow));

    let bucketBlocked = false;
    let bucketReason = '';
    let bucketCode = win.freePoolActive ? 'OK_FREE_POOL' : 'OK';
    let freePoolActive = win.freePoolActive;
    let freePoolSource = win.freePoolActive
      ? (contribFp.active ? 'both' : 'reset_window')
      : (contribFp.active ? 'contributed' : 'none');
    let freePoolRemainingPct = win.freePoolActive
      ? win.freePoolRemainingPct
      : (contribFp.active ? contribFp.remainingPct : 0);

    const enforceOnThisMember = member.role !== 'master' || Boolean(policy.allowMasterSelfBlock);

    if (enforceOnThisMember) {
      if (member.paused) {
        bucketBlocked = true;
        bucketCode = 'MEMBER_PAUSED';
        bucketReason = `母号已暂停成员「${member.displayName}」的使用权限，无法继续消耗额度。`;
        freePoolActive = false;
      } else if (member.role !== 'master' && updateRequired) {
        bucketBlocked = true;
        bucketCode = 'UPDATE_REQUIRED';
        const notePart = updatePolicy.updateMessage ? `（更新说明：${updatePolicy.updateMessage}）` : '';
        bucketReason = `当前插件版本 v${String(effectiveClientVersion).replace(/^v/i, '')} 低于母号要求的最低版本 v${updatePolicy.minRequiredVersion}${notePart}。请打开 Family Quota Guard 面板，点击「立即强制热更新」升级后再继续使用。`;
        freePoolActive = false;
      } else if (win.freePoolActive) {
        if (typeof effLim === 'number' && Number.isFinite(effLim) && effLim === 0 && !win.freePoolAllowZeroCapMembers) {
          bucketBlocked = true;
          bucketCode = 'BUCKET_FORBIDDEN';
          bucketReason = `母号已禁止成员「${member.displayName}」使用 ${BUCKET_LABELS[b]}（上限 0%）。`;
          freePoolActive = false;
        } else {
          bucketBlocked = false;
          bucketCode = 'OK_FREE_POOL';
          bucketReason = '';
          freePoolActive = true;
          freePoolSource = contribFp.active ? 'both' : 'reset_window';
          freePoolRemainingPct = win.freePoolRemainingPct;
        }
      } else if (typeof effLim === 'number' && Number.isFinite(effLim) && (basePersonal + pendingEst) >= effLim) {
        if (effLim === 0 && !win.freePoolAllowZeroCapMembers) {
          bucketBlocked = true;
          bucketCode = 'BUCKET_FORBIDDEN';
          bucketReason = `母号已禁止成员「${member.displayName}」使用 ${BUCKET_LABELS[b]}（上限 0%）。`;
          freePoolActive = false;
        } else if (policy.mode === 'shared_pool' && contribFp.rawRemainingPct > 0) {
          if (contribFp.remainingPct > 0 && pendingOverflow < contribFp.remainingPct) {
            bucketBlocked = false;
            bucketCode = 'OK_FREE_POOL';
            bucketReason = '';
            freePoolActive = true;
            freePoolSource = 'contributed';
            freePoolRemainingPct = contribAvailAfterPending;
          } else {
            bucketBlocked = true;
            bucketCode = effLim === 0 ? 'BUCKET_FORBIDDEN' : 'MEMBER_LIMIT_EXCEEDED';
            bucketReason = effLim === 0
              ? `母号已禁止成员「${member.displayName}」使用 ${BUCKET_LABELS[b]}（上限 0%）。`
              : `已达到 ${BUCKET_LABELS[b]} 有效上限（已用 ${personalUsedPct.toFixed(1)}% / 上限 ${effLim.toFixed(1)}%），且成员贡献自由池已耗尽（重置时间：${formatResetTime(poolBucket.cycleResetTime)}）。`;
            freePoolActive = false;
          }
        } else {
          bucketBlocked = true;
          bucketCode = effLim === 0 ? 'BUCKET_FORBIDDEN' : 'MEMBER_LIMIT_EXCEEDED';
          if (effLim === 0) {
            bucketReason = `母号已禁止成员「${member.displayName}」使用 ${BUCKET_LABELS[b]}（上限 0%）。`;
          } else {
            bucketReason = `已达到母号设置的 ${BUCKET_LABELS[b]} 阈值：当前已用 ${personalUsedPct.toFixed(1)}% / 上限 ${effLim.toFixed(1)}%（重置时间：${formatResetTime(poolBucket.cycleResetTime)}）。`;
          }
          freePoolActive = false;
        }
      }
    }

    if (bucketBlocked) {
      blockedBuckets.push(b);
    }

    bucketDetails[b] = {
      usedPct: totalUsedPct,
      personalUsedPct,
      remainingPersonalPct,
      limitPct: effLim,
      effectiveLimitPct: effLim,
      baseLimitPct,
      poolRemainingPct,
      reserveFloorPct,
      resetTime: poolBucket.cycleResetTime,
      fiveHourRemainingPct: typeof poolBucket.fiveHourRemainingFraction === 'number'
        ? roundPct(poolBucket.fiveHourRemainingFraction * 100)
        : null,
      fiveHourResetTime: poolBucket.fiveHourResetTime,
      freePoolActive,
      freePoolSource,
      freePoolRemainingPct,
      contributedFreePoolRemainingPct: contribFp.remainingPct,
      noticeActive: win.noticeActive,
      msUntilReset: win.msUntilReset,
      updateRequired: member.role !== 'master' && updateRequired,
      minRequiredVersion: updatePolicy.minRequiredVersion,
      blocked: bucketBlocked,
      code: bucketCode,
      reason: bucketReason,
    };
  }

  const isMemberUpdateRequired = member.role !== 'master' && updateRequired;

  if (bucket) {
    const targetBucket = normalizeBucket(bucket);
    const target = bucketDetails[targetBucket];
    return {
      allowed: !target.blocked,
      bucket: targetBucket,
      code: target.code,
      reason: target.reason,
      freePoolActive: target.freePoolActive,
      freePoolSource: target.freePoolSource,
      freePoolRemainingPct: target.freePoolRemainingPct,
      updateRequired: isMemberUpdateRequired,
      minRequiredVersion: updatePolicy.minRequiredVersion,
      blockedBuckets,
      buckets: bucketDetails,
      evaluatedAt: effectiveNowIso,
    };
  }

  const strict = resolveModelBucketStrict(modelName);
  if (strict !== 'unknown') {
    const target = bucketDetails[strict];
    return {
      allowed: !target.blocked,
      bucket: strict,
      code: target.code,
      reason: target.reason,
      freePoolActive: target.freePoolActive,
      freePoolSource: target.freePoolSource,
      freePoolRemainingPct: target.freePoolRemainingPct,
      updateRequired: isMemberUpdateRequired,
      minRequiredVersion: updatePolicy.minRequiredVersion,
      blockedBuckets,
      buckets: bucketDetails,
      evaluatedAt: effectiveNowIso,
    };
  }

  if (blockedBuckets.length > 0) {
    const blockedBucket = blockedBuckets.includes('thirdParty') && !blockedBuckets.includes('gemini')
      ? 'thirdParty'
      : blockedBuckets[0];
    const bDetail = bucketDetails[blockedBucket];
    const otherBucket = blockedBucket === 'thirdParty' ? 'gemini' : 'thirdParty';
    const trimmedModel = modelName ? String(modelName).trim() : '';
    const reason = trimmedModel && !bucketDetails[otherBucket].blocked
      ? `当前模型「${trimmedModel}」无法确定所属额度桶，且您的 ${BUCKET_LABELS[blockedBucket]} 已受限（${bDetail.reason}）。请手动切换至允许的 ${BUCKET_LABELS[otherBucket]} 模型后继续。`
      : bDetail.reason;
    return {
      allowed: false,
      bucket: blockedBucket,
      code: bDetail.code,
      reason,
      freePoolActive: false,
      freePoolSource: 'none',
      freePoolRemainingPct: 0,
      updateRequired: isMemberUpdateRequired,
      minRequiredVersion: updatePolicy.minRequiredVersion,
      blockedBuckets,
      buckets: bucketDetails,
      evaluatedAt: effectiveNowIso,
    };
  }

  const anyFree = bucketDetails.gemini.freePoolActive || bucketDetails.thirdParty.freePoolActive;
  return {
    allowed: true,
    bucket: 'gemini',
    code: anyFree ? 'OK_FREE_POOL' : 'OK',
    reason: '',
    freePoolActive: anyFree,
    freePoolSource: anyFree
      ? (bucketDetails.gemini.freePoolActive ? bucketDetails.gemini.freePoolSource : bucketDetails.thirdParty.freePoolSource)
      : 'none',
    freePoolRemainingPct: anyFree
      ? Math.max(bucketDetails.gemini.freePoolRemainingPct || 0, bucketDetails.thirdParty.freePoolRemainingPct || 0)
      : 0,
    updateRequired: isMemberUpdateRequired,
    minRequiredVersion: updatePolicy.minRequiredVersion,
    blockedBuckets,
    buckets: bucketDetails,
    evaluatedAt: effectiveNowIso,
  };
}
