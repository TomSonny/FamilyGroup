import { compareSemver, getCurrentPluginVersion } from './config.mjs';
import { resolveModelBucketStrict } from './transcriptParser.mjs';

const BUCKETS = ['gemini', 'thirdParty'];

const BUCKET_LABELS = {
  gemini: 'Gemini 周额度',
  thirdParty: 'Claude / GPT 第三方周额度',
};

export const DEFAULT_UPDATE_POLICY = {
  minRequiredVersion: null,
  forceUpdate: false,
  updateMessage: '',
  pushedAt: null,
  pushedBy: null,
};

export function normalizeUpdatePolicy(policy) {
  const raw = policy?.updatePolicy && typeof policy.updatePolicy === 'object'
    ? policy.updatePolicy
    : {};
  const minRaw = raw.minRequiredVersion ? String(raw.minRequiredVersion).trim().replace(/^v/i, '') : '';
  const minRequiredVersion = /^\d+\.\d+\.\d+$/.test(minRaw) ? minRaw : null;
  const forceUpdate = Boolean(raw.forceUpdate && minRequiredVersion);
  return {
    minRequiredVersion,
    forceUpdate,
    updateMessage: String(raw.updateMessage || '').trim().slice(0, 200),
    pushedAt: raw.pushedAt || null,
    pushedBy: raw.pushedBy || null,
  };
}

export function collectUpdateNotices({ config, state, pluginVersion } = {}) {
  if (!config || config.role === 'unconfigured') return [];
  const policy = state?.policy || state?.cachedPolicy || {};
  const up = normalizeUpdatePolicy(policy);
  if (!up.minRequiredVersion) return [];
  const localVersion = pluginVersion || getCurrentPluginVersion();
  if (compareSemver(localVersion, up.minRequiredVersion) >= 0) return [];
  const note = up.updateMessage ? `（${up.updateMessage}）` : '';
  return [
    {
      minRequiredVersion: up.minRequiredVersion,
      pushedAt: up.pushedAt || '',
      forceUpdate: up.forceUpdate,
      message: up.forceUpdate
        ? `⚠️ 插件强制更新提醒：母号已推送 v${up.minRequiredVersion}${note}，您当前为 v${localVersion}。请打开 Family Quota Guard 面板点击「立即强制热更新」。`
        : `🔔 插件更新提醒：母号已推送 v${up.minRequiredVersion}${note}，您当前为 v${localVersion}。可在 Family Quota Guard 面板点击「一键热更新」。`,
    },
  ];
}

export const DEFAULT_RESET_RELEASE_POLICY = {
  noticeHoursBeforeReset: 4,
  freePoolEnabled: true,
  freePoolHoursBeforeReset: 4,
  freePoolIncludeReserveFloor: true,
  freePoolAllowZeroCapMembers: true,
};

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
    freePoolIncludeReserveFloor: raw.freePoolIncludeReserveFloor === undefined
      ? DEFAULT_RESET_RELEASE_POLICY.freePoolIncludeReserveFloor
      : Boolean(raw.freePoolIncludeReserveFloor),
    freePoolAllowZeroCapMembers: raw.freePoolAllowZeroCapMembers === undefined
      ? DEFAULT_RESET_RELEASE_POLICY.freePoolAllowZeroCapMembers
      : Boolean(raw.freePoolAllowZeroCapMembers),
  };
}

export function formatDurationZh(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 60_000) return '不到1分钟';
  const totalMins = Math.floor(n / 60_000);
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hrs > 0 && mins > 0) return `${hrs}小时${mins}分钟`;
  if (hrs > 0) return `${hrs}小时`;
  return `${mins}分钟`;
}

export function computeBucketResetWindow(poolBucket, policy, bucket, nowMs = Date.now()) {
  const rel = normalizeResetReleasePolicy(policy);
  const mode = policy?.mode || 'shared_pool';
  const cycleResetTime = poolBucket?.cycleResetTime || null;
  const resetMs = cycleResetTime ? Date.parse(cycleResetTime) : NaN;
  const msUntilReset = Number.isFinite(resetMs) ? resetMs - nowMs : null;
  const noticeActive =
    rel.noticeHoursBeforeReset > 0 &&
    msUntilReset !== null &&
    msUntilReset > 0 &&
    msUntilReset <= rel.noticeHoursBeforeReset * 3600_000;
  const inFreePoolWindow =
    mode === 'shared_pool' &&
    rel.freePoolEnabled &&
    rel.freePoolHoursBeforeReset > 0 &&
    msUntilReset !== null &&
    msUntilReset > 0 &&
    msUntilReset <= rel.freePoolHoursBeforeReset * 3600_000;
  const poolRemainingPct =
    typeof poolBucket?.remainingPct === 'number' && Number.isFinite(poolBucket.remainingPct)
      ? Math.max(0, Math.min(100, Math.round(poolBucket.remainingPct * 1000) / 1000))
      : null;
  const reserveFloorPct = Number(policy?.reserveFloorPct?.[bucket] ?? 0);
  let freePoolRemainingPct = 0;
  if (inFreePoolWindow) {
    if (poolRemainingPct === null) {
      freePoolRemainingPct = null;
    } else if (rel.freePoolIncludeReserveFloor) {
      freePoolRemainingPct = Math.round(Math.max(0, poolRemainingPct) * 1000) / 1000;
    } else {
      freePoolRemainingPct = Math.round(Math.max(0, poolRemainingPct - reserveFloorPct) * 1000) / 1000;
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
    freePoolActive,
    freePoolRemainingPct,
  };
}

export function collectResetNotices({ state, nowMs = Date.now() }) {
  const policy = state?.policy || state?.cachedPolicy || {};
  const pool = state?.cachedPoolState || state?.poolState || {};
  const notices = [];
  for (const b of BUCKETS) {
    const poolBucket = pool?.[b];
    if (!poolBucket) continue;
    const win = computeBucketResetWindow(poolBucket, policy, b, nowMs);
    if (!win.noticeActive) continue;
    const remainingPct =
      typeof poolBucket.remainingPct === 'number' && Number.isFinite(poolBucket.remainingPct)
        ? poolBucket.remainingPct
        : null;
    if (remainingPct !== null && remainingPct <= 0.05) continue;
    const remText = remainingPct !== null ? `${remainingPct.toFixed(1)}%` : '未知';
    const message = win.freePoolActive
      ? `🎉 共享自由额度池已开放：${BUCKET_LABELS[b]} 将在 ${formatDurationZh(win.msUntilReset)} 后重置（当前剩余 ${remText}），剩余额度已自动分配至共享自由额度池，全员不限个人周阈值均可使用直至重置！`
      : `⏰ 周额度重置提醒：${BUCKET_LABELS[b]} 将在 ${formatDurationZh(win.msUntilReset)} 后重置（当前剩余 ${remText}），请合理安排使用避免过期浪费。`;
    notices.push({
      bucket: b,
      label: BUCKET_LABELS[b],
      cycleResetTime: win.cycleResetTime,
      msUntilReset: win.msUntilReset,
      remainingPct,
      freePoolActive: win.freePoolActive,
      freePoolRemainingPct: win.freePoolRemainingPct,
      message,
    });
  }
  return notices;
}

function formatReset(iso) {
  if (!iso) return '未知';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function clampPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 1000) / 1000));
}

export function evaluateLocalDecision({ config, state, modelName, bucket, nowMs = Date.now(), isOffline = false, pluginVersion } = {}) {
  if (!config || config.role === 'unconfigured' || !config.workerUrl || !config.token) {
    return { allowed: true, code: 'UNCONFIGURED', reason: '', inOfflineGrace: false, graceRemainingMinutes: null };
  }

  const localVersion = pluginVersion || getCurrentPluginVersion();
  const policy = state?.policy || state?.cachedPolicy || {
    mode: 'shared_pool',
    reserveFloorPct: { gemini: 20, thirdParty: 20 },
    offlinePolicy: { mode: 'grace_strict', graceMinutes: 10 },
    resetReleasePolicy: { ...DEFAULT_RESET_RELEASE_POLICY },
    updatePolicy: { ...DEFAULT_UPDATE_POLICY },
    allowMasterSelfBlock: false,
  };
  const updatePolicy = normalizeUpdatePolicy(policy);
  const updateRequired = Boolean(
    updatePolicy.forceUpdate &&
    updatePolicy.minRequiredVersion &&
    compareSemver(localVersion, updatePolicy.minRequiredVersion) < 0
  );

  if (config.role === 'master' && !policy.allowMasterSelfBlock) {
    return {
      allowed: true,
      code: 'MASTER_EXEMPT',
      reason: '',
      inOfflineGrace: false,
      graceRemainingMinutes: null,
      freePoolActive: false,
      freePoolRemainingPct: 0,
      updateRequired,
      minRequiredVersion: updatePolicy.minRequiredVersion,
      blockedBuckets: [],
    };
  }

  if (state?.authRevoked) {
    return {
      allowed: false,
      code: 'MEMBER_REVOKED',
      reason: '⛔ Family Quota Guard：您的成员权限已被母号移除或令牌失效，无法继续消耗额度。请在面板中重新加入家庭组。',
      inOfflineGrace: false,
      graceRemainingMinutes: null,
      freePoolActive: false,
      freePoolRemainingPct: 0,
      updateRequired: false,
      minRequiredVersion: updatePolicy.minRequiredVersion,
      blockedBuckets: ['gemini', 'thirdParty'],
    };
  }

  if (config.role !== 'master' && updateRequired) {
    const notePart = updatePolicy.updateMessage ? `（更新说明：${updatePolicy.updateMessage}）` : '';
    return {
      allowed: false,
      code: 'UPDATE_REQUIRED',
      reason: `⛔ Family Quota Guard：当前插件版本 v${String(localVersion).replace(/^v/i, '')} 低于母号要求的最低版本 v${updatePolicy.minRequiredVersion}${notePart}。请打开 Family Quota Guard 面板，点击「立即强制热更新」升级后再继续使用。`,
      inOfflineGrace: false,
      graceRemainingMinutes: null,
      freePoolActive: false,
      freePoolRemainingPct: 0,
      updateRequired: true,
      minRequiredVersion: updatePolicy.minRequiredVersion,
      blockedBuckets: ['gemini', 'thirdParty'],
    };
  }

  const offlineMode = policy.offlinePolicy?.mode || 'grace_strict';
  const graceMinutes = Math.max(0, Number(policy.offlinePolicy?.graceMinutes ?? 10));
  const lastOkMs = state?.lastSuccessfulSyncAt ? Date.parse(state.lastSuccessfulSyncAt) : NaN;
  const offlineElapsedMs = Number.isFinite(lastOkMs) ? Math.max(0, nowMs - lastOkMs) : Infinity;

  let inOfflineGrace = false;
  let graceRemainingMinutes = null;

  if (isOffline || (Number.isFinite(lastOkMs) && offlineElapsedMs > 60_000) || !Number.isFinite(lastOkMs)) {
    if (isOffline && offlineMode === 'strict') {
      return {
        allowed: false,
        code: 'OFFLINE_STRICT_BLOCK',
        reason: '⛔ Family Quota Guard：当前无法连接家庭组同步服务（严格离线拦截模式），已暂停继续消耗额度。请检查网络或稍后在面板点击「立即同步」。',
        inOfflineGrace: false,
        graceRemainingMinutes: 0,
        freePoolActive: false,
        freePoolRemainingPct: 0,
        blockedBuckets: ['gemini', 'thirdParty'],
      };
    }

    if (offlineMode === 'grace_strict') {
      const graceMs = graceMinutes * 60_000;
      if (isOffline && offlineElapsedMs > graceMs) {
        const mins = Number.isFinite(offlineElapsedMs) ? Math.floor(offlineElapsedMs / 60_000) : '未知';
        return {
          allowed: false,
          code: 'OFFLINE_GRACE_EXPIRED',
          reason: `⛔ Family Quota Guard：已离线超过宽限期（已离线 ${mins} 分钟 / 上限 ${graceMinutes} 分钟），无法同步最新额度。为保护家庭组周额度，已暂停继续使用，请恢复网络后重试。`,
          inOfflineGrace: false,
          graceRemainingMinutes: 0,
          freePoolActive: false,
          freePoolRemainingPct: 0,
          blockedBuckets: ['gemini', 'thirdParty'],
        };
      }
      if (isOffline) {
        inOfflineGrace = true;
        graceRemainingMinutes = Number.isFinite(offlineElapsedMs)
          ? Math.max(0, Math.ceil((graceMs - offlineElapsedMs) / 60_000))
          : 0;
      }
    }
  }

  const member = state?.cachedMemberState;
  const pool = state?.cachedPoolState;

  const effectivePaused = Boolean(member?.paused) && !(member?.legacyForceUpdateShim && !updateRequired);
  if (effectivePaused) {
    return {
      allowed: false,
      code: 'MEMBER_PAUSED',
      reason: `⛔ Family Quota Guard：母号已暂停成员「${member.displayName || config.displayName}」的使用权限，无法继续消耗额度。`,
      inOfflineGrace,
      graceRemainingMinutes,
      freePoolActive: false,
      freePoolRemainingPct: 0,
      updateRequired: false,
      minRequiredVersion: updatePolicy.minRequiredVersion,
      blockedBuckets: ['gemini', 'thirdParty'],
    };
  }

  const blockedBuckets = [];
  const bucketResults = {};

  for (const b of BUCKETS) {
    const poolBucket = pool?.[b] || {};
    const memberBucket = member?.usage?.[b] || {};
    const baseLimitPct = member?.limits?.[b];
    const limitPct = member?.effectiveLimits && member.effectiveLimits[b] !== undefined
      ? member.effectiveLimits[b]
      : baseLimitPct;
    const baseUsed = Number(memberBucket.usedPct || 0);
    const freePoolUsedBase = Number(memberBucket.freePoolUsedPct || 0);
    const basePersonal = typeof memberBucket.personalUsedPct === 'number' && Number.isFinite(memberBucket.personalUsedPct)
      ? Math.max(0, Math.min(100, memberBucket.personalUsedPct))
      : Math.max(0, baseUsed - freePoolUsedBase);
    const rawRate = Number(poolBucket.pctPerCostUnit || 1e-7);
    const rate = Number.isFinite(rawRate) && rawRate > 0 ? Math.max(1e-9, Math.min(0.0001, rawRate)) : 1e-7;
    const pendingUnits = Number(state?.localOfflinePending?.[b]?.costUnits || 0);
    const windowCap = (poolBucket.calibratedSamples || 0) > 0 ? 15.0 : 1.0;
    let estimatedExtraPct = policy.mode === 'shared_pool' && pendingUnits > 0
      ? Math.min(pendingUnits * rate, windowCap)
      : 0;
    const poolRemainingPct = typeof poolBucket.remainingPct === 'number' ? poolBucket.remainingPct : null;
    if (policy.mode === 'shared_pool' && poolRemainingPct !== null) {
      const totalPoolUsedPct = clampPct(100 - poolRemainingPct);
      const maxAllowedTotal = Math.max(baseUsed, totalPoolUsedPct + 2.0);
      estimatedExtraPct = Math.min(estimatedExtraPct, Math.max(0, maxAllowedTotal - baseUsed));
    }
    const usedPct = clampPct(baseUsed + estimatedExtraPct);
    const personalUsedPct = clampPct(basePersonal + estimatedExtraPct);
    const reserveFloorPct = Number(policy.reserveFloorPct?.[b] ?? 0);
    const win = computeBucketResetWindow(poolBucket, policy, b, nowMs);

    const fpMeta = poolBucket.freePool || {};
    const contribRawRem = Math.max(0, Number(fpMeta.contributedRawRemainingPct ?? 0));
    const contribPoolAboveFloor = poolRemainingPct === null
      ? contribRawRem
      : Math.max(0, poolRemainingPct - reserveFloorPct);
    const contribRem = Math.max(0, Math.min(contribRawRem, contribPoolAboveFloor));
    const contribActive = policy.mode === 'shared_pool' && contribRem > 0;
    const isReserveFloorHit =
      policy.mode === 'shared_pool' &&
      config.role !== 'master' &&
      poolRemainingPct !== null &&
      reserveFloorPct > 0 &&
      poolRemainingPct <= reserveFloorPct;
    const pendingOverflow = typeof limitPct === 'number' && Number.isFinite(limitPct)
      ? Math.max(0, personalUsedPct - limitPct)
      : 0;

    let res;
    if (win.freePoolActive) {
      if (typeof limitPct === 'number' && Number.isFinite(limitPct) && limitPct === 0 && !win.freePoolAllowZeroCapMembers) {
        res = {
          allowed: false,
          code: 'BUCKET_FORBIDDEN',
          reason: `⛔ Family Quota Guard：母号已禁止您使用 ${BUCKET_LABELS[b]}（上限 0%）。可切换至其他允许的模型或联系母号调整阈值。`,
          bucket: b,
          usedPct,
          personalUsedPct,
          limitPct,
          poolRemainingPct,
          reserveFloorPct,
          freePoolActive: false,
          freePoolSource: 'none',
          freePoolRemainingPct: win.freePoolRemainingPct,
          inOfflineGrace,
          graceRemainingMinutes,
        };
      } else {
        res = {
          allowed: true,
          code: inOfflineGrace ? 'OK_OFFLINE_GRACE' : 'OK_FREE_POOL',
          reason: '',
          bucket: b,
          usedPct,
          personalUsedPct,
          limitPct: limitPct ?? null,
          poolRemainingPct,
          reserveFloorPct,
          freePoolActive: true,
          freePoolSource: contribActive ? 'both' : 'reset_window',
          freePoolRemainingPct: win.freePoolRemainingPct,
          inOfflineGrace,
          graceRemainingMinutes,
        };
      }
    } else if (typeof limitPct === 'number' && Number.isFinite(limitPct) && personalUsedPct >= limitPct) {
      if (limitPct === 0 && !win.freePoolAllowZeroCapMembers) {
        res = {
          allowed: false,
          code: 'BUCKET_FORBIDDEN',
          reason: `⛔ Family Quota Guard：母号已禁止您使用 ${BUCKET_LABELS[b]}（上限 0%）。可切换至其他允许的模型或联系母号调整阈值。`,
          bucket: b,
          usedPct,
          personalUsedPct,
          limitPct,
          poolRemainingPct,
          reserveFloorPct,
          freePoolActive: false,
          freePoolSource: 'none',
          freePoolRemainingPct: 0,
          inOfflineGrace,
          graceRemainingMinutes,
        };
      } else if (policy.mode === 'shared_pool' && contribRawRem > 0) {
        if (isReserveFloorHit) {
          res = {
            allowed: false,
            code: 'RESERVE_FLOOR_REACHED',
            reason: `⛔ Family Quota Guard：共享家庭池 ${BUCKET_LABELS[b]} 剩余 ${poolRemainingPct.toFixed(1)}% 已触及母号预留底线 ${reserveFloorPct.toFixed(1)}%（重置时间：${formatReset(poolBucket.cycleResetTime)}），子成员已暂停消耗。`,
            bucket: b,
            usedPct,
            personalUsedPct,
            limitPct,
            poolRemainingPct,
            reserveFloorPct,
            freePoolActive: false,
            freePoolSource: 'none',
            freePoolRemainingPct: 0,
            inOfflineGrace,
            graceRemainingMinutes,
          };
        } else if (contribRem > 0 && pendingOverflow < contribRem) {
          res = {
            allowed: true,
            code: inOfflineGrace ? 'OK_OFFLINE_GRACE' : 'OK_FREE_POOL',
            reason: '',
            bucket: b,
            usedPct,
            personalUsedPct,
            limitPct,
            poolRemainingPct,
            reserveFloorPct,
            freePoolActive: true,
            freePoolSource: 'contributed',
            freePoolRemainingPct: Math.round(Math.max(0, contribRem - pendingOverflow) * 1000) / 1000,
            inOfflineGrace,
            graceRemainingMinutes,
          };
        } else {
          res = {
            allowed: false,
            code: limitPct === 0 ? 'BUCKET_FORBIDDEN' : 'MEMBER_LIMIT_EXCEEDED',
            reason: limitPct === 0
              ? `⛔ Family Quota Guard：母号已禁止您使用 ${BUCKET_LABELS[b]}（上限 0%）。可切换至其他允许的模型或联系母号调整阈值。`
              : `⛔ Family Quota Guard：您已达到 ${BUCKET_LABELS[b]} 有效上限（已用 ${personalUsedPct.toFixed(1)}% / 上限 ${limitPct.toFixed(1)}%），且成员贡献自由池已耗尽（重置时间：${formatReset(poolBucket.cycleResetTime)}）。`,
            bucket: b,
            usedPct,
            personalUsedPct,
            limitPct,
            poolRemainingPct,
            reserveFloorPct,
            freePoolActive: false,
            freePoolSource: 'none',
            freePoolRemainingPct: 0,
            inOfflineGrace,
            graceRemainingMinutes,
          };
        }
      } else {
        res = limitPct === 0
          ? {
              allowed: false,
              code: 'BUCKET_FORBIDDEN',
              reason: `⛔ Family Quota Guard：母号已禁止您使用 ${BUCKET_LABELS[b]}（上限 0%）。可切换至其他允许的模型或联系母号调整阈值。`,
              bucket: b,
              usedPct,
              personalUsedPct,
              limitPct,
              poolRemainingPct,
              reserveFloorPct,
              freePoolActive: false,
              freePoolSource: 'none',
              freePoolRemainingPct: 0,
              inOfflineGrace,
              graceRemainingMinutes,
            }
          : {
              allowed: false,
              code: 'MEMBER_LIMIT_EXCEEDED',
              reason: `⛔ Family Quota Guard：您已达到母号设置的 ${BUCKET_LABELS[b]} 阈值（已用 ${personalUsedPct.toFixed(1)}% / 上限 ${limitPct.toFixed(1)}%，重置时间：${formatReset(poolBucket.cycleResetTime)}），无法继续消耗该额度。`,
              bucket: b,
              usedPct,
              personalUsedPct,
              limitPct,
              poolRemainingPct,
              reserveFloorPct,
              freePoolActive: false,
              freePoolSource: 'none',
              freePoolRemainingPct: 0,
              inOfflineGrace,
              graceRemainingMinutes,
            };
      }
    } else if (isReserveFloorHit) {
      res = {
        allowed: false,
        code: 'RESERVE_FLOOR_REACHED',
        reason: `⛔ Family Quota Guard：共享家庭池 ${BUCKET_LABELS[b]} 剩余 ${poolRemainingPct.toFixed(1)}% 已触及母号预留底线 ${reserveFloorPct.toFixed(1)}%（重置时间：${formatReset(poolBucket.cycleResetTime)}），子成员已暂停消耗。`,
        bucket: b,
        usedPct,
        personalUsedPct,
        limitPct: limitPct ?? null,
        poolRemainingPct,
        reserveFloorPct,
        freePoolActive: false,
        freePoolSource: 'none',
        freePoolRemainingPct: 0,
        inOfflineGrace,
        graceRemainingMinutes,
      };
    } else {
      res = {
        allowed: true,
        code: inOfflineGrace ? 'OK_OFFLINE_GRACE' : 'OK',
        reason: '',
        bucket: b,
        usedPct,
        personalUsedPct,
        limitPct: limitPct ?? null,
        poolRemainingPct,
        reserveFloorPct,
        freePoolActive: contribActive,
        freePoolSource: contribActive ? 'contributed' : 'none',
        freePoolRemainingPct: contribActive ? contribRem : 0,
        inOfflineGrace,
        graceRemainingMinutes,
      };
    }

    if (!res.allowed) blockedBuckets.push(b);
    bucketResults[b] = res;
  }

  if (bucket === 'thirdParty' || bucket === 'gemini') {
    return { ...bucketResults[bucket], blockedBuckets, buckets: bucketResults };
  }

  const strict = resolveModelBucketStrict(modelName);
  if (strict === 'gemini' || strict === 'thirdParty') {
    return { ...bucketResults[strict], blockedBuckets, buckets: bucketResults };
  }

  if (blockedBuckets.length > 0) {
    const blockedBucket = blockedBuckets.includes('thirdParty') && !blockedBuckets.includes('gemini')
      ? 'thirdParty'
      : blockedBuckets[0];
    const bRes = bucketResults[blockedBucket];
    const otherBucket = blockedBucket === 'thirdParty' ? 'gemini' : 'thirdParty';
    const trimmedModel = modelName ? String(modelName).trim() : '';
    const reason = trimmedModel && bucketResults[otherBucket].allowed
      ? `⛔ Family Quota Guard：当前模型「${trimmedModel}」无法确定所属额度桶，且您的 ${BUCKET_LABELS[blockedBucket]} 已受限（${bRes.reason.replace(/^⛔ Family Quota Guard：/, '')}）。请手动切换至允许的 ${BUCKET_LABELS[otherBucket]} 模型后继续。`
      : bRes.reason;
    return {
      ...bRes,
      reason,
      blockedBuckets,
      buckets: bucketResults,
    };
  }

  const anyFree = bucketResults.gemini.freePoolActive || bucketResults.thirdParty.freePoolActive;
  const gRes = bucketResults.gemini;
  return {
    ...gRes,
    code: inOfflineGrace ? 'OK_OFFLINE_GRACE' : (anyFree ? 'OK_FREE_POOL' : 'OK'),
    freePoolActive: anyFree,
    freePoolRemainingPct: anyFree
      ? Math.max(bucketResults.gemini.freePoolRemainingPct || 0, bucketResults.thirdParty.freePoolRemainingPct || 0)
      : 0,
    blockedBuckets,
    buckets: bucketResults,
  };
}
