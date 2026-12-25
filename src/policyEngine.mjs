import { classifyModelBucket } from './transcriptParser.mjs';

const BUCKET_LABELS = {
  gemini: 'Gemini 周额度',
  thirdParty: 'Claude / GPT 第三方周额度',
};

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

export function evaluateLocalDecision({ config, state, modelName, bucket, nowMs = Date.now(), isOffline = false }) {
  if (!config || config.role === 'unconfigured' || !config.workerUrl || !config.token) {
    return { allowed: true, code: 'UNCONFIGURED', reason: '', inOfflineGrace: false, graceRemainingMinutes: null };
  }

  const policy = state?.policy || state?.cachedPolicy || {
    mode: 'shared_pool',
    reserveFloorPct: { gemini: 20, thirdParty: 20 },
    offlinePolicy: { mode: 'grace_strict', graceMinutes: 10 },
    allowMasterSelfBlock: false,
  };

  if (config.role === 'master' && !policy.allowMasterSelfBlock) {
    return { allowed: true, code: 'MASTER_EXEMPT', reason: '', inOfflineGrace: false, graceRemainingMinutes: null };
  }

  if (state?.authRevoked) {
    return {
      allowed: false,
      code: 'MEMBER_REVOKED',
      reason: '⛔ Family Quota Guard：您的成员权限已被母号移除或令牌失效，无法继续消耗额度。请在面板中重新加入家庭组。',
      inOfflineGrace: false,
      graceRemainingMinutes: null,
    };
  }

  const effectiveBucket = bucket === 'thirdParty' || bucket === 'gemini' ? bucket : classifyModelBucket(modelName);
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

  if (member?.paused) {
    return {
      allowed: false,
      code: 'MEMBER_PAUSED',
      reason: `⛔ Family Quota Guard：母号已暂停成员「${member.displayName || config.displayName}」的使用权限，无法继续消耗额度。`,
      inOfflineGrace,
      graceRemainingMinutes,
    };
  }

  const poolBucket = pool?.[effectiveBucket] || {};
  const memberBucket = member?.usage?.[effectiveBucket] || {};
  const limitPct = member?.limits?.[effectiveBucket];
  const baseUsed = Number(memberBucket.usedPct || 0);
  const rawRate = Number(poolBucket.pctPerCostUnit || 1e-7);
  const rate = Number.isFinite(rawRate) && rawRate > 0 ? Math.max(1e-9, Math.min(0.0001, rawRate)) : 1e-7;
  const pendingUnits = Number(state?.localOfflinePending?.[effectiveBucket]?.costUnits || 0);
  const windowCap = (poolBucket.calibratedSamples || 0) > 0 ? 5.0 : 1.0;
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

  if (typeof limitPct === 'number' && Number.isFinite(limitPct) && usedPct >= limitPct) {
    if (limitPct === 0) {
      return {
        allowed: false,
        code: 'BUCKET_FORBIDDEN',
        reason: `⛔ Family Quota Guard：母号已禁止您使用 ${BUCKET_LABELS[effectiveBucket]}（上限 0%）。可切换至其他允许的模型或联系母号调整阈值。`,
        inOfflineGrace,
        graceRemainingMinutes,
      };
    }
    return {
      allowed: false,
      code: 'MEMBER_LIMIT_EXCEEDED',
      reason: `⛔ Family Quota Guard：您已达到母号设置的 ${BUCKET_LABELS[effectiveBucket]} 阈值（已用 ${usedPct.toFixed(1)}% / 上限 ${limitPct.toFixed(1)}%，重置时间：${formatReset(poolBucket.cycleResetTime)}），无法继续消耗该额度。`,
      inOfflineGrace,
      graceRemainingMinutes,
    };
  }

  const reserveFloorPct = Number(policy.reserveFloorPct?.[effectiveBucket] ?? 0);
  if (
    policy.mode === 'shared_pool' &&
    config.role !== 'master' &&
    poolRemainingPct !== null &&
    reserveFloorPct > 0 &&
    poolRemainingPct <= reserveFloorPct
  ) {
    return {
      allowed: false,
      code: 'RESERVE_FLOOR_REACHED',
      reason: `⛔ Family Quota Guard：共享家庭池 ${BUCKET_LABELS[effectiveBucket]} 剩余 ${poolRemainingPct.toFixed(1)}% 已触及母号预留底线 ${reserveFloorPct.toFixed(1)}%（重置时间：${formatReset(poolBucket.cycleResetTime)}），子成员已暂停消耗。`,
      inOfflineGrace,
      graceRemainingMinutes,
    };
  }

  return {
    allowed: true,
    code: inOfflineGrace ? 'OK_OFFLINE_GRACE' : 'OK',
    reason: '',
    bucket: effectiveBucket,
    usedPct,
    limitPct: limitPct ?? null,
    poolRemainingPct,
    reserveFloorPct,
    inOfflineGrace,
    graceRemainingMinutes,
  };
}
