import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Family Quota Guard', version: '1.3.6' }, {});

const uiState = {
  data: null,
  busy: false,
  error: '',
  setupTab: 'master', // 'master' | 'member'
  masterTab: 'members', // 'members' | 'invites' | 'policy'
  editingMemberId: null,
  confirmActionKey: null,
  lastCreatedInvite: null,
  draftMember: {},
  arbitrate: {
    open: false,
    bucket: 'gemini',
    amountInput: '',
    selectedMemberIds: null,
    note: '',
  },
  contribute: {
    open: false,
    bucket: 'gemini',
    targetType: 'free_pool', // 'free_pool' | 'member'
    targetMemberId: '',
    amountInput: '',
    note: '',
  },
  pushUpdate: {
    minVersion: '',
    forceUpdate: true,
    message: '',
    initialized: false,
  },
};

const root = document.getElementById('app');
const toastEl = document.getElementById('toast');
let toastTimer = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, isError = false) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.style.borderColor = isError ? 'rgba(239,68,68,0.6)' : '';
  toastEl.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

async function copyText(text, label = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
    return;
  } catch {
    // fallback inside restricted iframes
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    document.execCommand('copy');
    showToast(label);
  } catch {
    showToast('复制失败，请手动选中复制', true);
  } finally {
    document.body.removeChild(ta);
  }
}

function fmtPct(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  return `${Number(v).toFixed(1)}%`;
}

function fmtShortPct(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  const n = Number(v);
  if (n > 0 && n < 10 && Math.abs(n - Math.round(n)) >= 0.05) {
    return `${n.toFixed(1)}%`;
  }
  return `${Math.round(n)}%`;
}

function fmtOpenCountdown(cycleResetTime, hoursBeforeReset) {
  if (!cycleResetTime) return '等待周期数据';
  const resetMs = Date.parse(cycleResetTime);
  if (!Number.isFinite(resetMs)) return '等待周期数据';
  const openMs = resetMs - Number(hoursBeforeReset ?? 4) * 3600_000;
  if (openMs <= Date.now()) return '已进入开放窗口';
  return fmtCountdown(new Date(openMs).toISOString());
}

function remainingRingTone(rem, { isFreePool = false } = {}) {
  if (isFreePool) return 'freepool';
  if (rem === null || rem === undefined || Number.isNaN(Number(rem))) return 'muted';
  const n = Number(rem);
  if (n <= 15) return 'danger';
  if (n <= 35) return 'warn';
  return 'ok';
}

function usageRingTone(ratio, blocked = false, isFreePool = false) {
  if (isFreePool) return 'freepool';
  if (blocked || ratio >= 90) return 'danger';
  if (ratio >= 70) return 'warn';
  return 'info';
}

function renderRingGauge({
  pct,
  size = 92,
  stroke = 8,
  tone = 'ok',
  markerPct = null,
  centerMain = '—',
  centerSub = '',
  tooltip = '',
}) {
  const val = pct === null || pct === undefined || Number.isNaN(Number(pct))
    ? null
    : Math.max(0, Math.min(100, Number(pct)));
  const hasMarker = typeof markerPct === 'number' && Number.isFinite(markerPct) && markerPct > 0 && markerPct < 100;
  const pad = hasMarker ? 3 : 1;
  const cx = size / 2;
  const r = (size - stroke) / 2 - pad;
  const circ = 2 * Math.PI * r;
  const dashOffset = val === null ? circ : circ * (1 - val / 100);
  const scaleCls = size <= 54 ? 'mini' : (size <= 86 ? 'md' : 'lg');

  let markerSvg = '';
  if (hasMarker) {
    const angle = (-90 + (markerPct / 100) * 360) * (Math.PI / 180);
    const mx = cx + r * Math.cos(angle);
    const my = cx + r * Math.sin(angle);
    markerSvg = `<circle cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="3.5" class="fqg-ring-marker" />`;
  }

  return `
    <div class="fqg-ring-box ${scaleCls}" style="width:${size}px;height:${size}px;"${tooltip ? ` title="${esc(tooltip)}"` : ''}>
      <svg class="fqg-ring-svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true">
        <circle cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" class="fqg-ring-track" stroke-width="${stroke}" />
        <circle cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" class="fqg-ring-progress ${esc(tone)}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" stroke-opacity="${val !== null && val > 0 ? 1 : 0}" transform="rotate(-90 ${cx} ${cx})" />
        ${markerSvg}
      </svg>
      <div class="fqg-ring-center">
        <span class="fqg-ring-val">${esc(centerMain)}</span>
        ${centerSub ? `<span class="fqg-ring-sub">${esc(centerSub)}</span>` : ''}
      </div>
    </div>
  `;
}

function fmtVersion(v) {
  if (!v) return '';
  return `v${String(v).replace(/^v/i, '')}`;
}

function fmtLimit(v) {
  if (v === null || v === undefined) return '不限';
  if (Number(v) === 0) return '0% (禁止)';
  return `${Number(v).toFixed(1)}%`;
}

function fmtTime(iso) {
  if (!iso) return '未同步';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtCountdown(iso) {
  if (!iso) return '未知';
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return fmtTime(iso);
  if (ms <= 0) return '即将刷新';
  const mins = Math.floor(ms / 60000);
  const days = Math.floor(mins / 1440);
  const hrs = Math.floor((mins % 1440) / 60);
  const remMins = mins % 60;
  if (days > 0) return `${days}天 ${hrs}小时后`;
  if (hrs > 0) return `${hrs}小时 ${remMins}分钟后`;
  return `${remMins}分钟后`;
}

function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(Math.round(num));
}

function onlineStatus(lastSeenAt) {
  if (!lastSeenAt) return { label: '从未上报', cls: 'warn' };
  const diffMin = Math.floor((Date.now() - Date.parse(lastSeenAt)) / 60000);
  if (diffMin <= 15) return { label: '在线', cls: 'ok' };
  if (diffMin <= 120) return { label: `${diffMin}分钟前`, cls: 'info' };
  const hrs = Math.floor(diffMin / 60);
  return { label: `${hrs}小时前`, cls: 'warn' };
}

function barClass(pct) {
  if (pct >= 90) return 'danger';
  if (pct >= 70) return 'warn';
  return '';
}

async function callAppTool(name, args = {}) {
  uiState.busy = true;
  uiState.error = '';
  render();
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.isError) {
      const msg = res?.content?.[0]?.text || '操作失败';
      throw new Error(msg.replace(/^Error:\s*/, ''));
    }
    if (res?.structuredContent) {
      uiState.data = res.structuredContent;
      if (res.structuredContent.lastCreatedInvite) {
        uiState.lastCreatedInvite = res.structuredContent.lastCreatedInvite;
      }
    }
    return res?.structuredContent;
  } catch (err) {
    uiState.error = err?.message || String(err);
    showToast(uiState.error, true);
    throw err;
  } finally {
    uiState.busy = false;
    render();
  }
}

async function refreshState() {
  try {
    const data = await callAppTool('quota_app_get_state', {});
    uiState.data = data;
  } catch {
    // error already rendered
  }
}

function renderPoolCard(title, poolBucket, mode, opts = {}) {
  const b = poolBucket || {};
  const rem = typeof b.remainingPct === 'number' ? b.remainingPct : null;
  const used = typeof b.usedPct === 'number' ? b.usedPct : null;
  const unattr = Number(b.unattributedUsedPct || 0);
  const bucketKey = opts.bucketKey || '';
  const isThisArbOpen = uiState.arbitrate.open && uiState.arbitrate.bucket === bucketKey;
  const isFree = Boolean(b.freePool?.active);
  const alloc = opts.allocation || null;

  const ringTone = remainingRingTone(rem, { isFreePool: isFree });
  const statusTag = isFree
    ? '<span class="fqg-badge ok">自由池开放中</span>'
    : (b.pendingUpward
        ? '<span class="fqg-badge warn">待二次确认回升</span>'
        : (b.resetNotice?.active ? '<span class="fqg-badge warn">即将重置</span>' : ''));
  const cycleStartPct = typeof b.cycleStartRemainingPct === 'number' ? b.cycleStartRemainingPct : 100;
  const calGapPct = typeof b.calibrationGapPct === 'number' ? b.calibrationGapPct : 0;

  let allocLabel = mode === 'shared_pool' ? '真实额度' : '统计模式';
  let allocHtml = mode === 'shared_pool' ? '100% 全额开放' : '独立额度';
  if (mode === 'shared_pool' && alloc) {
    allocLabel = '已分配总额';
    if (alloc.unlimitedCount > 0) {
      allocHtml = `${fmtPct(alloc.allocatedPct)} + ${alloc.unlimitedCount}人不限`;
    } else if (alloc.overAllocatedPct > 0) {
      allocHtml = `<span style="color:var(--fg-warning);">${fmtPct(alloc.allocatedPct)} (超配 ${fmtPct(alloc.overAllocatedPct)})</span>`;
    } else if (alloc.allocatedPct === 100) {
      allocHtml = `<strong style="color:var(--fg-success);">100.0% (满额分配)</strong>`;
    } else {
      allocHtml = `${fmtPct(alloc.allocatedPct)} (余 ${fmtPct(alloc.unallocatedPct)})`;
    }
  }

  return `
    <div class="fqg-card">
      <div class="fqg-card-head">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <h3 class="fqg-card-title">${esc(title)}</h3>
          ${statusTag}
        </div>
        <span class="fqg-muted">${b.cycleResetTime ? `重置：${esc(fmtCountdown(b.cycleResetTime))}` : '等待采集快照'}</span>
      </div>
      <div class="fqg-ring-card-body">
        ${renderRingGauge({
          pct: rem,
          size: 96,
          stroke: 8,
          tone: ringTone,
          markerPct: null,
          centerMain: rem !== null ? fmtPct(rem) : '—',
          centerSub: isFree ? '自由池中' : '周剩余',
        })}
        <div class="fqg-ring-card-info">
          <div class="fqg-kv-list">
            <div class="fqg-kv-row">
              <span class="fqg-muted">已用占比</span>
              <strong>${used !== null ? fmtPct(used) : '—'}</strong>
            </div>
            <div class="fqg-kv-row">
              <span class="fqg-muted">周重置</span>
              <span>${b.cycleResetTime ? esc(fmtCountdown(b.cycleResetTime)) : '等待采集'}</span>
            </div>
            <div class="fqg-kv-row">
              <span class="fqg-muted">${esc(allocLabel)}</span>
              <span>${allocHtml}</span>
            </div>
            <div class="fqg-kv-row">
              <span class="fqg-muted">${isFree ? '自由池剩余' : '校准次数'}</span>
              <span>${isFree ? fmtPct(b.freePool.remainingPct) : `${b.calibratedSamples || 0} 次`}</span>
            </div>
            ${cycleStartPct < 99.9 ? `
              <div class="fqg-kv-row">
                <span class="fqg-muted">本轮起点</span>
                <span style="color:var(--fg-warning);">${fmtPct(cycleStartPct)}</span>
              </div>
            ` : ''}
          </div>
          ${Math.abs(calGapPct) >= 0.5 ? `
            <div class="fqg-actions" style="gap:6px;margin-top:6px;">
              <span class="fqg-unattr-chip">校准偏差：${fmtPct(Math.abs(calGapPct))}</span>
            </div>
          ` : ''}
          ${unattr > 0 ? `
            <div class="fqg-actions" style="gap:6px;margin-top:6px;">
              <span class="fqg-unattr-chip">未归因：${fmtPct(unattr)}</span>
              ${opts.isMaster && mode === 'shared_pool' && bucketKey ? `
                <button class="fqg-btn small warn" data-action="open-arbitrate" data-bucket="${esc(bucketKey)}" data-toggle="1" ${uiState.busy ? 'disabled' : ''}>${isThisArbOpen ? '收起仲裁' : '仲裁平摊'}</button>
              ` : ''}
            </div>
          ` : ''}
        </div>
      </div>
    </div>
  `;
}

function renderMasterFiveHourSection(data) {
  const pool = data?.poolState || {};
  const snap = data?.localUsageSnapshot || {};
  const m5 = data?.masterFiveHour || {};

  const resolveBucket = (key, title) => {
    const entry = m5[key];
    const snapB = snap[key];
    const poolB = pool[key];
    const rem = typeof entry?.remainingPct === 'number'
      ? entry.remainingPct
      : (typeof snapB?.fiveHourRemainingFraction === 'number'
          ? Math.round(snapB.fiveHourRemainingFraction * 100000) / 1000
          : (typeof poolB?.masterFiveHourRemainingPct === 'number'
              ? poolB.masterFiveHourRemainingPct
              : (typeof poolB?.fiveHourRemainingPct === 'number' ? poolB.fiveHourRemainingPct : null)));
    const used = typeof entry?.usedPct === 'number'
      ? entry.usedPct
      : (rem !== null ? Math.max(0, Math.min(100, Math.round((100 - rem) * 1000) / 1000)) : null);
    const resetTime = entry?.resetTime || snapB?.fiveHourResetTime || poolB?.masterFiveHourResetTime || poolB?.fiveHourResetTime || null;
    const capturedAt = entry?.capturedAt || snap?.capturedAt || poolB?.masterFiveHourSnapshotAt || null;
    let badge = '<span class="fqg-badge">等待采集</span>';
    if (rem !== null) {
      if (rem <= 15) badge = '<span class="fqg-badge danger">紧张</span>';
      else if (rem <= 35) badge = '<span class="fqg-badge warn">偏低</span>';
      else badge = '<span class="fqg-badge ok">充裕</span>';
    }
    return { key, title, rem, used, resetTime, capturedAt, badge };
  };

  const items = [
    resolveBucket('gemini', '母号 Gemini 5h 额度'),
    resolveBucket('thirdParty', '母号 Claude / GPT 3P 5h 额度'),
  ];
  const latestCapture = items.map((x) => x.capturedAt).filter(Boolean).sort().pop() || null;

  return `
    <div class="fqg-section fqg-5h-section">
      <div class="fqg-section-head">
        <h2 class="fqg-section-title">母号账号 5 小时额度</h2>
        <span class="fqg-muted">${latestCapture ? `采样：${esc(fmtTime(latestCapture))}` : '等待母号采集 5h 快照'}</span>
      </div>
      <div class="fqg-grid">
        ${items.map((item) => `
          <div class="fqg-card">
            <div class="fqg-card-head">
              <h3 class="fqg-card-title">${esc(item.title)}</h3>
              ${item.badge}
            </div>
            <div class="fqg-ring-card-body">
              ${renderRingGauge({
                pct: item.rem,
                size: 84,
                stroke: 7,
                tone: remainingRingTone(item.rem),
                centerMain: item.rem !== null ? fmtPct(item.rem) : '—',
                centerSub: '5h 剩余',
              })}
              <div class="fqg-ring-card-info">
                <div class="fqg-kv-list">
                  <div class="fqg-kv-row">
                    <span class="fqg-muted">已消耗</span>
                    <strong>${item.used !== null ? fmtPct(item.used) : '—'}</strong>
                  </div>
                  <div class="fqg-kv-row">
                    <span class="fqg-muted">重置倒计时</span>
                    <span>${item.resetTime ? esc(fmtCountdown(item.resetTime)) : '等待采集'}</span>
                  </div>
                  <div class="fqg-kv-row">
                    <span class="fqg-muted">重置时刻</span>
                    <span class="fqg-muted">${item.resetTime ? esc(fmtTime(item.resetTime)) : '—'}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

function getArbitrateResolvedState(data) {
  const bucket = uiState.arbitrate.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
  const availPct = Number(data?.poolState?.[bucket]?.unattributedUsedPct || 0);
  const availableCenti = Math.max(0, Math.round(availPct * 100));
  const members = data?.members || [];
  const liveIds = new Set(members.map((m) => m.memberId));
  const rawSelected = Array.isArray(uiState.arbitrate.selectedMemberIds)
    ? uiState.arbitrate.selectedMemberIds
    : members.map((m) => m.memberId);
  const selectedIds = rawSelected.filter((id) => liveIds.has(id));
  const selectedSet = new Set(selectedIds);
  const selectedMembers = members.filter((m) => selectedSet.has(m.memberId));

  const amountStr = String(uiState.arbitrate.amountInput ?? '').trim();
  const parsedAmount = amountStr === '' ? availPct : Number(amountStr);
  const requestedCenti = Number.isFinite(parsedAmount) && parsedAmount > 0 ? Math.round(parsedAmount * 100) : 0;
  let errorMsg = '';
  if (availableCenti <= 0) {
    errorMsg = '当前额度桶没有可仲裁的未归因额度。';
  } else if (amountStr !== '' && (!Number.isFinite(parsedAmount) || parsedAmount <= 0)) {
    errorMsg = '请输入大于 0 的仲裁额度百分比。';
  } else if (requestedCenti <= 0) {
    errorMsg = '仲裁额度不能小于 0.01%。';
  } else if (requestedCenti > availableCenti) {
    errorMsg = `超出当前未归因总额（${fmtPct(availableCenti / 100)}）。`;
  } else if (selectedMembers.length === 0) {
    errorMsg = '请至少选择 1 位家庭组成员参与平摊。';
  }

  const sharesById = new Map();
  if (!errorMsg && selectedMembers.length > 0) {
    const baseCenti = Math.floor(requestedCenti / selectedMembers.length);
    const remCenti = requestedCenti - baseCenti * selectedMembers.length;
    for (let i = 0; i < selectedMembers.length; i++) {
      const m = selectedMembers[i];
      sharesById.set(m.memberId, (baseCenti + (i < remCenti ? 1 : 0)) / 100);
    }
  }

  const remainingPct = errorMsg ? availPct : Math.max(0, availableCenti - requestedCenti) / 100;
  const distributedPct = errorMsg ? 0 : requestedCenti / 100;
  const perMemberHint = !errorMsg && selectedMembers.length > 0 ? distributedPct / selectedMembers.length : 0;

  return {
    bucket,
    bucketLabel: bucket === 'thirdParty' ? 'Claude / GPT 3P' : 'Gemini',
    availPct,
    availableCenti,
    members,
    selectedIds,
    selectedSet,
    selectedMembers,
    distributedPct,
    remainingPct,
    perMemberHint,
    sharesById,
    errorMsg,
  };
}

function openArbitratePanel(bucket, data) {
  const b = bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
  const avail = Math.round(Number(data?.poolState?.[b]?.unattributedUsedPct || 0) * 100) / 100;
  uiState.arbitrate = {
    open: true,
    bucket: b,
    amountInput: avail > 0 ? String(avail) : '',
    selectedMemberIds: (data?.members || []).map((m) => m.memberId),
    note: '',
  };
  uiState.error = '';
}

function buildArbPreviewHtml(arb) {
  if (arb.errorMsg) {
    return `<span class="fqg-muted" style="color:var(--fg-danger);">${esc(arb.errorMsg)}</span>`;
  }
  return `预览：将 <strong>${esc(arb.bucketLabel)}</strong> 的 <strong>${arb.distributedPct.toFixed(2).replace(/\.?0+$/, '')}%</strong> 未归因额度平摊给 <strong>${arb.selectedMembers.length}</strong> 位成员（人均约 <strong>+${arb.perMemberHint.toFixed(2)}%</strong>），仲裁后剩余未归因 <strong>${arb.remainingPct.toFixed(2)}%</strong>。`;
}

function syncArbitratePreview() {
  if (!uiState.data || !uiState.arbitrate.open) return;
  const arb = getArbitrateResolvedState(uiState.data);
  const previewEl = document.getElementById('arb-preview');
  if (previewEl) {
    previewEl.innerHTML = buildArbPreviewHtml(arb);
  }
  const submitBtn = document.getElementById('arb-submit');
  if (submitBtn) {
    submitBtn.disabled = Boolean(uiState.busy || arb.errorMsg);
  }
  const items = root.querySelectorAll('.fqg-arb-member-preview');
  for (const el of items) {
    const id = el.dataset.memberId;
    const m = arb.members.find((x) => x.memberId === id);
    if (!m) continue;
    const share = arb.sharesById.get(id);
    if (share === undefined) {
      el.textContent = '未参与';
      el.className = 'fqg-arb-member-preview fqg-muted';
      continue;
    }
    const curUsed = Number(m.usage?.[arb.bucket]?.usedPct || 0);
    const lim = m.limits?.[arb.bucket];
    const nextUsed = Math.min(100, curUsed + share);
    const willBlock = typeof lim === 'number' && Number.isFinite(lim) && nextUsed >= lim;
    el.textContent = `+${share.toFixed(2)}% → ${nextUsed.toFixed(1)}%${willBlock ? ' (达上限)' : ''}`;
    el.className = `fqg-arb-member-preview ${willBlock ? 'warn-danger' : 'warn-ok'}`;
  }
}

function renderArbitrationPanel(data) {
  const arb = getArbitrateResolvedState(data);
  const gUnattr = Number(data?.poolState?.gemini?.unattributedUsedPct || 0);
  const tUnattr = Number(data?.poolState?.thirdParty?.unattributedUsedPct || 0);

  return `
    <div class="fqg-card fqg-arb-card">
      <div class="fqg-card-head">
        <div>
          <h3 class="fqg-card-title">仲裁未归因额度（手动平摊）</h3>
          <div class="fqg-muted">将共享池中无法自动归因的消耗，由管理员手动平均分摊给所选家庭组成员，并同步计入其已用占比与阈值判定。</div>
        </div>
        <button class="fqg-btn small" data-action="close-arbitrate" ${uiState.busy ? 'disabled' : ''}>关闭</button>
      </div>

      <div class="fqg-form-grid">
        <div class="fqg-field">
          <label>额度桶</label>
          <select id="arb-bucket" class="fqg-select">
            <option value="gemini" ${arb.bucket === 'gemini' ? 'selected' : ''}>Gemini 周额度（未归因 ${fmtPct(gUnattr)}）</option>
            <option value="thirdParty" ${arb.bucket === 'thirdParty' ? 'selected' : ''}>Claude / GPT 3P（未归因 ${fmtPct(tUnattr)}）</option>
          </select>
        </div>
        <div class="fqg-field">
          <label>本次平摊额度 (%)</label>
          <div style="display:flex;gap:6px;">
            <input id="arb-amount" type="number" min="0.01" max="${arb.availPct || 100}" step="0.01" class="fqg-input" value="${esc(uiState.arbitrate.amountInput)}" placeholder="输入百分比" />
            <button class="fqg-btn small" data-action="arb-fill-all" ${uiState.busy || arb.availPct <= 0 ? 'disabled' : ''} style="white-space:nowrap;">全部 (${fmtPct(arb.availPct)})</button>
          </div>
        </div>
        <div class="fqg-field" style="grid-column: 1 / -1;">
          <label>仲裁备注（可选，记入审计日志）</label>
          <input id="arb-note" class="fqg-input" maxlength="120" value="${esc(uiState.arbitrate.note)}" placeholder="例如：网页端或离线消耗，全员平摊" />
        </div>
      </div>

      <div class="fqg-split" style="margin-bottom:8px;">
        <span style="font-size:12px;font-weight:600;color:var(--fg-2);">选择参与平摊的成员（${arb.selectedIds.length}/${arb.members.length}）</span>
        <div class="fqg-actions">
          <button class="fqg-btn small" data-action="arb-preset" data-preset="all">全部成员</button>
          <button class="fqg-btn small" data-action="arb-preset" data-preset="members">仅子成员</button>
          <button class="fqg-btn small" data-action="arb-preset" data-preset="active">排除已暂停</button>
        </div>
      </div>

      <div class="fqg-arb-members">
        ${arb.members.map((m) => {
          const checked = arb.selectedSet.has(m.memberId);
          const curUsed = Number(m.usage?.[arb.bucket]?.usedPct || 0);
          const lim = m.limits?.[arb.bucket];
          const share = arb.sharesById.get(m.memberId);
          const nextUsed = share !== undefined ? Math.min(100, curUsed + share) : curUsed;
          const willBlock = share !== undefined && typeof lim === 'number' && Number.isFinite(lim) && nextUsed >= lim;
          return `
            <label class="fqg-arb-member ${checked ? 'selected' : ''}">
              <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                <input type="checkbox" class="fqg-arb-member-check" value="${esc(m.memberId)}" ${checked ? 'checked' : ''} />
                <span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(m.displayName)}</span>
                ${m.role === 'master' ? '<span class="fqg-badge info">母号</span>' : '<span class="fqg-badge">成员</span>'}
                ${m.paused ? '<span class="fqg-badge danger">已暂停</span>' : ''}
              </div>
              <div style="display:flex;justify-content:space-between;gap:8px;font-size:11px;margin-top:4px;">
                <span class="fqg-muted">当前 ${fmtPct(curUsed)} / ${fmtLimit(lim)}</span>
                <span class="fqg-arb-member-preview ${share === undefined ? 'fqg-muted' : (willBlock ? 'warn-danger' : 'warn-ok')}" data-member-id="${esc(m.memberId)}">
                  ${share === undefined ? '未参与' : `+${share.toFixed(2)}% → ${nextUsed.toFixed(1)}%${willBlock ? ' (达上限)' : ''}`}
                </span>
              </div>
            </label>
          `;
        }).join('')}
      </div>

      <div id="arb-preview" class="fqg-arb-preview">${buildArbPreviewHtml(arb)}</div>

      <div class="fqg-actions" style="justify-content:flex-end;">
        <button class="fqg-btn small" data-action="close-arbitrate" ${uiState.busy ? 'disabled' : ''}>取消</button>
        <button id="arb-submit" class="fqg-btn primary" data-action="submit-arbitrate" ${uiState.busy || arb.errorMsg ? 'disabled' : ''}>
          ${uiState.busy ? '仲裁执行中...' : '确认仲裁平摊'}
        </button>
      </div>
    </div>
  `;
}

function getContributeResolvedState(data) {
  const bucket = uiState.contribute.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
  const bucketLabel = bucket === 'thirdParty' ? 'Claude / GPT 3P' : 'Gemini';
  const targetType = uiState.contribute.targetType === 'member' ? 'member' : 'free_pool';
  const mode = data?.policy?.mode || 'shared_pool';
  const self = data?.memberState || {};
  const isMaster = data?.config?.role === 'master';
  const poolBucket = data?.poolState?.[bucket] || {};
  const fp = poolBucket.freePool || {};
  const poolRemPct = typeof poolBucket.remainingPct === 'number' && Number.isFinite(poolBucket.remainingPct)
    ? poolBucket.remainingPct
    : null;
  const alreadyContributedRaw = Math.max(
    0,
    Number(fp.contributedRawRemainingPct ?? Math.max(0, Number(fp.contributedTotalPct || 0) - Number(fp.contributedUsedPct || 0)))
  );

  const effLim = self.effectiveLimits && self.effectiveLimits[bucket] !== undefined
    ? self.effectiveLimits[bucket]
    : (self.limits?.[bucket] ?? null);
  const personalUsed = typeof self.usage?.[bucket]?.personalUsedPct === 'number'
    ? self.usage[bucket].personalUsedPct
    : Math.max(0, Number(self.usage?.[bucket]?.usedPct || 0) - Number(self.usage?.[bucket]?.freePoolUsedPct || 0));

  let canDonorContribute = true;
  let maxPct = 0;
  let donorBlockMsg = '';
  if (mode !== 'shared_pool') {
    canDonorContribute = false;
    donorBlockMsg = '当前为独立额度模式，仅共享家庭周额度池模式支持贡献或赠予额度。';
  } else if (self.paused) {
    canDonorContribute = false;
    donorBlockMsg = '您的账号当前处于暂停状态，无法贡献或赠予额度。';
  } else if (effLim !== null && Number.isFinite(Number(effLim))) {
    const personalRem = Math.max(0, Math.round((Number(effLim) - personalUsed) * 100) / 100);
    maxPct = targetType === 'free_pool' && poolRemPct !== null
      ? Math.max(0, Math.round(Math.min(personalRem, Math.max(0, poolRemPct - alreadyContributedRaw)) * 100) / 100)
      : personalRem;
  } else if (isMaster) {
    const basePool = poolRemPct !== null ? poolRemPct : 100;
    maxPct = targetType === 'free_pool'
      ? Math.max(0, Math.round(Math.max(0, basePool - alreadyContributedRaw) * 100) / 100)
      : Math.max(0, Math.round(basePool * 100) / 100);
  } else {
    canDonorContribute = false;
    donorBlockMsg = `您的 ${bucketLabel} 当前为不限额度，没有固定个人剩余额度可定量转出。`;
  }

  const maxCenti = Math.max(0, Math.round(maxPct * 100));
  const rawPeers = Array.isArray(data?.peers) ? data.peers : [];
  const allowZeroCap = data?.policy?.resetReleasePolicy?.freePoolAllowZeroCapMembers !== false;
  const eligiblePeers = rawPeers.filter((peer) => {
    if (!peer || peer.isSelf || peer.paused) return false;
    return true;
  });

  let targetPeer = null;
  if (targetType === 'member') {
    targetPeer = eligiblePeers.find((peer) => peer.memberId === uiState.contribute.targetMemberId) || eligiblePeers[0] || null;
  }

  const amountStr = String(uiState.contribute.amountInput ?? '').trim();
  const parsedAmount = amountStr === '' ? 0 : Number(amountStr);
  const requestedCenti = Number.isFinite(parsedAmount) && parsedAmount > 0 ? Math.round(parsedAmount * 100) : 0;

  let errorMsg = '';
  if (!canDonorContribute) {
    errorMsg = donorBlockMsg;
  } else if (maxCenti <= 0) {
    errorMsg = `${bucketLabel} 当前没有可转出的剩余额度。`;
  } else if (targetType === 'member' && !targetPeer) {
    errorMsg = '当前没有可接收赠予的其他活跃成员。';
  } else if (targetType === 'member' && targetPeer && !isMaster && targetPeer.limits?.[bucket] === 0 && (targetPeer.effectiveLimits?.[bucket] ?? 0) === 0 && !allowZeroCap) {
    errorMsg = `母号当前已禁止向 0% 上限成员「${targetPeer.displayName}」赠予 ${bucketLabel}。`;
  } else if (amountStr === '' || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    errorMsg = '请拖动滑块或输入要贡献/赠予的额度百分比。';
  } else if (requestedCenti < 1) {
    errorMsg = '转出额度不能小于 0.01%。';
  } else if (requestedCenti > maxCenti) {
    errorMsg = `超出当前可转出剩余额度（${fmtPct(maxCenti / 100)}）。`;
  } else if (targetType === 'member' && targetPeer) {
    const targetEff = targetPeer.effectiveLimits?.[bucket];
    if (typeof targetEff === 'number' && Number.isFinite(targetEff)) {
      const headroomCenti = Math.max(0, Math.round((100 - targetEff) * 100));
      if (requestedCenti > headroomCenti) {
        errorMsg = `「${targetPeer.displayName}」当前有效上限 ${fmtPct(targetEff)}，最多可再接收 ${fmtPct(headroomCenti / 100)}。`;
      }
    }
  }

  const amountPct = requestedCenti / 100;
  const beforeDonorLimit = effLim !== null && Number.isFinite(Number(effLim)) ? Number(effLim) : null;
  const afterDonorLimit = beforeDonorLimit !== null ? Math.max(0, Math.round((beforeDonorLimit - amountPct) * 100) / 100) : null;
  const beforeTargetLimit = targetPeer && typeof targetPeer.effectiveLimits?.[bucket] === 'number'
    ? targetPeer.effectiveLimits[bucket]
    : null;
  const afterTargetLimit = beforeTargetLimit !== null ? Math.min(100, Math.round((beforeTargetLimit + amountPct) * 100) / 100) : null;
  const afterFreePoolRem = Math.round((alreadyContributedRaw + amountPct) * 100) / 100;

  return {
    bucket,
    bucketLabel,
    targetType,
    isMaster,
    maxPct: maxCenti / 100,
    maxCenti,
    eligiblePeers,
    targetPeer,
    amountPct,
    requestedCenti,
    beforeDonorLimit,
    afterDonorLimit,
    beforeTargetLimit,
    afterTargetLimit,
    alreadyContributedRaw,
    afterFreePoolRem,
    errorMsg,
    canDonorContribute,
  };
}

function buildContribPreviewHtml(c) {
  if (c.errorMsg) {
    return `<span class="fqg-muted" style="color:var(--fg-danger);">${esc(c.errorMsg)}</span>`;
  }
  const donorPart = c.afterDonorLimit !== null
    ? `您的有效上限将从 <strong>${fmtPct(c.beforeDonorLimit)}</strong> 调整为 <strong>${fmtPct(c.afterDonorLimit)}</strong>`
    : '将从共享可用余量中拨出';
  if (c.targetType === 'free_pool') {
    return `预览：贡献 <strong>${c.amountPct.toFixed(2).replace(/\.?0+$/, '')}%</strong> <strong>${esc(c.bucketLabel)}</strong> 至 <strong>共享自由额度池</strong>（${donorPart}，自由池贡献余额预计 <strong>${fmtPct(c.afterFreePoolRem)}</strong>，本周期内全员超额可用，无预留底线，可 100% 用尽真实余量）。`;
  }
  const targetPart = c.afterTargetLimit !== null
    ? `「${esc(c.targetPeer.displayName)}」有效上限 <strong>${fmtPct(c.beforeTargetLimit)} → ${fmtPct(c.afterTargetLimit)}</strong>`
    : `「${esc(c.targetPeer.displayName)}」（当前不限额）`;
  return `预览：将 <strong>${c.amountPct.toFixed(2).replace(/\.?0+$/, '')}%</strong> <strong>${esc(c.bucketLabel)}</strong> 赠予给 ${targetPart}（${donorPart}，仅本周期有效）。`;
}

function syncContributePreview() {
  if (!uiState.data) return;
  const c = getContributeResolvedState(uiState.data);
  const previewEl = document.getElementById('contrib-preview');
  if (previewEl) {
    previewEl.innerHTML = buildContribPreviewHtml(c);
  }
  const submitBtn = document.getElementById('contrib-submit');
  if (submitBtn) {
    submitBtn.disabled = Boolean(uiState.busy || c.errorMsg);
  }
  const rangeEl = document.getElementById('contrib-range');
  if (rangeEl && document.activeElement !== rangeEl) {
    rangeEl.value = c.requestedCenti > 0 ? String(Math.min(c.maxPct, c.amountPct)) : '0';
  }
  const amtEl = document.getElementById('contrib-amount');
  if (amtEl && document.activeElement !== amtEl) {
    amtEl.value = uiState.contribute.amountInput;
  }
}

function computeBucketAvailableForContribute(data, bucket) {
  const prevBucket = uiState.contribute.bucket;
  const prevType = uiState.contribute.targetType;
  uiState.contribute.bucket = bucket;
  const maxPct = getContributeResolvedState(data).maxPct;
  uiState.contribute.bucket = prevBucket;
  uiState.contribute.targetType = prevType;
  return maxPct;
}

function renderContributePanel(data, { collapsible = false } = {}) {
  if ((data?.policy?.mode || 'shared_pool') !== 'shared_pool') return '';
  const c = getContributeResolvedState(data);
  const gAvail = computeBucketAvailableForContribute(data, 'gemini');
  const tAvail = computeBucketAvailableForContribute(data, 'thirdParty');
  const contributions = Array.isArray(data?.contributions) ? data.contributions : [];
  const sliderMax = c.maxPct > 0 ? c.maxPct : 1;
  const sliderVal = c.requestedCenti > 0 ? Math.min(sliderMax, c.amountPct) : 0;

  return `
    <div class="fqg-card fqg-contrib-card">
      <div class="fqg-card-head">
        <div>
          <h3 class="fqg-card-title">🤝 贡献或赠予剩余额度</h3>
          <div class="fqg-muted">将本周期剩余周额度投入「共享自由额度池」全员共用，或直接赠予指定家庭成员（精确到 0.01%，下周期自动重置）。</div>
        </div>
        ${collapsible ? `<button class="fqg-btn small" data-action="toggle-contribute" ${uiState.busy ? 'disabled' : ''}>收起</button>` : ''}
      </div>

      <div class="fqg-form-grid">
        <div class="fqg-field">
          <label>选择额度桶</label>
          <select id="contrib-bucket" class="fqg-select">
            <option value="gemini" ${c.bucket === 'gemini' ? 'selected' : ''}>Gemini 周额度（可转出 ${fmtPct(gAvail)}）</option>
            <option value="thirdParty" ${c.bucket === 'thirdParty' ? 'selected' : ''}>Claude / GPT 3P（可转出 ${fmtPct(tAvail)}）</option>
          </select>
        </div>

        <div class="fqg-field">
          <label>转出去向</label>
          <div class="fqg-seg-group">
            <button type="button" class="fqg-seg-btn ${c.targetType === 'free_pool' ? 'active' : ''}" data-action="contrib-target-type" data-type="free_pool" ${uiState.busy ? 'disabled' : ''}>🎉 共享自由池</button>
            <button type="button" class="fqg-seg-btn ${c.targetType === 'member' ? 'active' : ''}" data-action="contrib-target-type" data-type="member" ${uiState.busy ? 'disabled' : ''}>🎁 赠予给个人</button>
          </div>
        </div>

        ${c.targetType === 'member' ? `
          <div class="fqg-field" style="grid-column: 1 / -1;">
            <label>赠予给谁</label>
            ${c.eligiblePeers.length === 0 ? `
              <div class="fqg-muted" style="color:var(--fg-warning);padding:6px 0;">暂无可接收赠予的其他活跃成员</div>
            ` : `
              <select id="contrib-target" class="fqg-select">
                ${c.eligiblePeers.map((peer) => {
                  const lim = peer.effectiveLimits?.[c.bucket];
                  const rem = peer.remainingPersonalPct?.[c.bucket];
                  const capDesc = lim === null || lim === undefined
                    ? '不限额'
                    : `上限 ${fmtPct(lim)} · 剩余 ${rem !== null && rem !== undefined ? fmtPct(rem) : '—'}`;
                  const selected = c.targetPeer && peer.memberId === c.targetPeer.memberId;
                  return `<option value="${esc(peer.memberId)}" ${selected ? 'selected' : ''}>${esc(peer.displayName)}${peer.role === 'master' ? '（母号）' : ''} — ${esc(capDesc)}</option>`;
                }).join('')}
              </select>
            `}
          </div>
        ` : ''}
      </div>

      <div class="fqg-field" style="margin-bottom:8px;">
        <div class="fqg-split">
          <label>调节转出额度比例（当前可转出上限：<strong>${fmtPct(c.maxPct)}</strong>）</label>
          <div class="fqg-actions" style="gap:4px;">
            <button type="button" class="fqg-btn small" data-action="contrib-pct" data-ratio="0.25" ${uiState.busy || c.maxPct <= 0 ? 'disabled' : ''}>25%</button>
            <button type="button" class="fqg-btn small" data-action="contrib-pct" data-ratio="0.5" ${uiState.busy || c.maxPct <= 0 ? 'disabled' : ''}>50%</button>
            <button type="button" class="fqg-btn small" data-action="contrib-pct" data-ratio="0.75" ${uiState.busy || c.maxPct <= 0 ? 'disabled' : ''}>75%</button>
            <button type="button" class="fqg-btn small" data-action="contrib-pct" data-ratio="1" ${uiState.busy || c.maxPct <= 0 ? 'disabled' : ''}>全部</button>
          </div>
        </div>
        <div class="fqg-range-row">
          <input id="contrib-range" type="range" class="fqg-range" min="0" max="${sliderMax}" step="0.1" value="${sliderVal}" ${c.maxPct <= 0 || !c.canDonorContribute ? 'disabled' : ''} />
          <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
            <input id="contrib-amount" type="number" class="fqg-input" style="width:92px;" min="0.01" max="${c.maxPct || 100}" step="0.01" value="${esc(uiState.contribute.amountInput)}" placeholder="0.00" ${c.maxPct <= 0 || !c.canDonorContribute ? 'disabled' : ''} />
            <span class="fqg-muted">%</span>
          </div>
        </div>
      </div>

      <div class="fqg-field" style="margin-bottom:8px;">
        <label>留言备注（可选）</label>
        <input id="contrib-note" class="fqg-input" maxlength="120" value="${esc(uiState.contribute.note)}" placeholder="例如：本周不用了，给有需要的成员使用" />
      </div>

      <div id="contrib-preview" class="fqg-arb-preview">${buildContribPreviewHtml(c)}</div>

      <div class="fqg-actions" style="justify-content:flex-end;">
        <button id="contrib-submit" class="fqg-btn primary" data-action="submit-contribute" ${uiState.busy || c.errorMsg ? 'disabled' : ''}>
          ${uiState.busy ? '提交中...' : (c.targetType === 'free_pool' ? '确认贡献至自由池' : '确认赠予给该成员')}
        </button>
      </div>

      ${contributions.length > 0 ? `
        <div class="fqg-contrib-history">
          <div class="fqg-muted" style="margin-bottom:5px;font-weight:600;">近期贡献与赠予记录</div>
          <div class="fqg-list">
            ${contributions.slice(0, 5).map((item) => `
              <div class="fqg-list-item" style="padding:6px 9px;font-size:11.5px;">
                <div class="fqg-split">
                  <span>
                    <strong>${esc(item.fromDisplayName)}</strong>
                    ${item.targetType === 'free_pool' ? '贡献至 <strong>共享自由池</strong>' : `赠予给 <strong>${esc(item.toDisplayName)}</strong>`}
                    · <span class="fqg-contrib-tag">${item.bucket === 'thirdParty' ? '3P' : 'Gemini'} ${Number(item.amountPct || 0).toFixed(2).replace(/\.?0+$/, '')}%</span>
                  </span>
                  <span class="fqg-muted">${esc(fmtTime(item.timestamp))}</span>
                </div>
                ${item.note ? `<div class="fqg-muted" style="margin-top:2px;">备注：${esc(item.note)}</div>` : ''}
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}
    </div>
  `;
}

function renderResetFreePoolSection(data) {
  const policy = data?.policy || {};
  const rel = policy.resetReleasePolicy || {
    noticeHoursBeforeReset: 4,
    freePoolEnabled: true,
    freePoolHoursBeforeReset: 4,
    freePoolIncludeReserveFloor: true,
    freePoolAllowZeroCapMembers: true,
  };
  const pool = data?.poolState || {};
  const entries = [
    { key: 'gemini', label: 'Gemini 自由池', b: pool.gemini },
    { key: 'thirdParty', label: 'Claude / GPT 3P 自由池', b: pool.thirdParty },
  ].filter((x) => x.b);

  const noticeOnlyBuckets = entries.filter((x) => x.b?.resetNotice?.active && !x.b?.freePool?.active);
  const parts = [];

  for (const { label, b } of noticeOnlyBuckets) {
    parts.push(`
      <div class="fqg-banner">
        ⏰ 周额度重置提醒：<strong>${esc(label)}</strong> 将在 <strong>${esc(fmtCountdown(b.cycleResetTime))}</strong> 重置（当前剩余 ${fmtPct(b.remainingPct)}），请合理安排使用避免过期浪费。
      </div>
    `);
  }

  const anyContribActive = entries.some((x) => x.b?.freePool?.contributedActive);
  if (policy.mode !== 'individual' && (rel.freePoolEnabled !== false || anyContribActive) && entries.length > 0) {
    const anyResetActive = entries.some((x) => x.b?.freePool?.resetWindowActive);
    const anyActive = anyResetActive || anyContribActive;
    const hours = rel.freePoolHoursBeforeReset ?? 4;
    const includeFloor = rel.freePoolIncludeReserveFloor !== false;
    const headerBadge = anyResetActive
      ? '已开放 · 全员不限个人周阈值'
      : (anyContribActive ? '成员贡献已开放 · 超额可用' : `重置前 ${hours}h 自动开放`);
    const headerRight = anyResetActive
      ? '100% 真实余量全额开放'
      : (anyContribActive ? '无预留底线 · 100% 真实额度可用' : '可由成员随时贡献剩余额度');
    parts.push(`
      <div class="fqg-card fqg-freepool-card ${anyActive ? 'active' : 'standby'}">
        <div class="fqg-card-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <h3 class="fqg-card-title">${anyActive ? '🎉 共享自由额度池' : '共享自由额度池'}</h3>
            <span class="fqg-badge ${anyActive ? 'ok' : 'info'}">${esc(headerBadge)}</span>
          </div>
          <div class="fqg-actions" style="gap:6px;">
            <span class="fqg-muted">${esc(headerRight)}</span>
            ${data?.config?.role === 'master' && policy.mode === 'shared_pool' ? `
              <button class="fqg-btn small" data-action="toggle-contribute" ${uiState.busy ? 'disabled' : ''}>${uiState.contribute.open ? '收起贡献' : '贡献/赠予额度'}</button>
            ` : ''}
          </div>
        </div>
        <div class="fqg-freepool-grid">
          ${entries.map(({ label, b }) => {
            const fp = b.freePool || {};
            if (fp.resetWindowActive) {
              const rem = typeof fp.remainingPct === 'number' ? fp.remainingPct : b.remainingPct;
              const alloc = typeof fp.allocatedPct === 'number' && fp.allocatedPct > 0 ? fp.allocatedPct : rem;
              const ringPct = alloc && alloc > 0 && rem !== null ? Math.min(100, (rem / alloc) * 100) : (rem ?? 0);
              return `
                <div class="fqg-freepool-item">
                  ${renderRingGauge({
                    pct: ringPct,
                    size: 80,
                    stroke: 7,
                    tone: 'freepool',
                    centerMain: rem !== null ? fmtPct(rem) : '—',
                    centerSub: '自由剩余',
                  })}
                  <div class="fqg-ring-card-info">
                    <div class="fqg-split" style="margin-bottom:4px;">
                      <strong>${esc(label)}</strong>
                      <span class="fqg-badge ok">${fp.contributedActive ? '窗口+贡献' : '开放中'}</span>
                    </div>
                    <div class="fqg-kv-list">
                      <div class="fqg-kv-row"><span class="fqg-muted">已分配</span><strong>${fmtPct(alloc)}</strong></div>
                      <div class="fqg-kv-row"><span class="fqg-muted">自由池已用</span><span>${fmtPct(fp.usedPct || 0)}</span></div>
                      ${Number(fp.contributedTotalPct || 0) > 0 ? `<div class="fqg-kv-row"><span class="fqg-muted">成员贡献</span><span>${fmtPct(fp.contributedRemainingPct || 0)} / ${fmtPct(fp.contributedTotalPct)}</span></div>` : ''}
                      <div class="fqg-kv-row"><span class="fqg-muted">重置</span><span>${esc(fmtCountdown(b.cycleResetTime))}</span></div>
                    </div>
                  </div>
                </div>
              `;
            }
            if (fp.contributedActive) {
              const cTotal = Number(fp.contributedTotalPct || 0);
              const cUsed = Number(fp.contributedUsedPct || 0);
              const cRem = Number(fp.contributedRemainingPct || 0);
              const ringPct = cTotal > 0 ? Math.min(100, (cRem / cTotal) * 100) : 0;
              return `
                <div class="fqg-freepool-item">
                  ${renderRingGauge({
                    pct: ringPct,
                    size: 80,
                    stroke: 7,
                    tone: 'freepool',
                    centerMain: fmtPct(cRem),
                    centerSub: '贡献剩余',
                  })}
                  <div class="fqg-ring-card-info">
                    <div class="fqg-split" style="margin-bottom:4px;">
                      <strong>${esc(label)}</strong>
                      <span class="fqg-badge ok">成员贡献池</span>
                    </div>
                    <div class="fqg-kv-list">
                      <div class="fqg-kv-row"><span class="fqg-muted">贡献总额</span><strong>${fmtPct(cTotal)}</strong></div>
                      <div class="fqg-kv-row"><span class="fqg-muted">已消耗</span><span>${fmtPct(cUsed)}</span></div>
                      <div class="fqg-kv-row"><span class="fqg-muted">周重置</span><span>${esc(fmtCountdown(b.cycleResetTime))}</span></div>
                    </div>
                  </div>
                </div>
              `;
            }
            const rem = typeof b.remainingPct === 'number' ? b.remainingPct : null;
            const previewPct = rem;
            return `
              <div class="fqg-freepool-item">
                ${renderRingGauge({
                  pct: previewPct,
                  size: 80,
                  stroke: 7,
                  tone: previewPct !== null && previewPct > 0 ? 'info' : 'muted',
                  centerMain: previewPct !== null ? fmtPct(previewPct) : '—',
                  centerSub: '预计释放',
                })}
                <div class="fqg-ring-card-info">
                  <div class="fqg-split" style="margin-bottom:4px;">
                    <strong>${esc(label)}</strong>
                    <span class="fqg-badge">待开放</span>
                  </div>
                  <div class="fqg-kv-list">
                    <div class="fqg-kv-row"><span class="fqg-muted">距开放</span><span>${esc(fmtOpenCountdown(b.cycleResetTime, hours))}</span></div>
                    <div class="fqg-kv-row"><span class="fqg-muted">周重置</span><span>${esc(fmtCountdown(b.cycleResetTime))}</span></div>
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `);
  }

  return parts.join('');
}

function renderForceUpdateGate(data) {
  const enf = data?.updateEnforcement || {};
  const minVer = enf.minRequiredVersion || data?.policy?.updatePolicy?.minRequiredVersion || '1.3.6';
  const curVer = data?.pluginVersion || enf.currentVersion || '1.3.6';
  const note = enf.updateMessage || data?.policy?.updatePolicy?.updateMessage || '';
  const pushedAt = enf.pushedAt || data?.policy?.updatePolicy?.pushedAt || null;
  return `
    <div class="fqg-card fqg-force-gate">
      <div class="fqg-card-head">
        <div>
          <h2 class="fqg-card-title" style="font-size:15px;color:var(--fg-danger);">⛔ 需要强制热更新后继续使用</h2>
          <p class="fqg-muted" style="margin:4px 0 0;">母号已推送必更版本，当前客户端版本低于最低要求，对话额度调用已暂停。</p>
        </div>
        <span class="fqg-badge danger">UPDATE_REQUIRED</span>
      </div>
      <div class="fqg-kv-list" style="margin:10px 0 12px;padding:10px 12px;background:var(--bg-1);border:1px solid var(--bd-1);border-radius:8px;">
        <div class="fqg-kv-row"><span class="fqg-muted">当前本地版本</span><strong>${esc(fmtVersion(curVer))}</strong></div>
        <div class="fqg-kv-row"><span class="fqg-muted">要求最低版本</span><strong style="color:var(--fg-danger);">${esc(fmtVersion(minVer))}</strong></div>
        ${pushedAt ? `<div class="fqg-kv-row"><span class="fqg-muted">推送时间</span><span>${esc(fmtTime(pushedAt))}</span></div>` : ''}
        ${note ? `<div class="fqg-kv-row"><span class="fqg-muted">更新说明</span><span>${esc(note)}</span></div>` : ''}
      </div>
      <div class="fqg-actions">
        <button class="fqg-btn primary" data-action="apply-force-update" ${uiState.busy ? 'disabled' : ''}>
          ${uiState.busy ? '正在强制热更新...' : `立即强制热更新至 ${fmtVersion(minVer)}`}
        </button>
        <button class="fqg-btn small" data-action="check-update" ${uiState.busy ? 'disabled' : ''}>检查更新</button>
        <button class="fqg-btn small" data-action="sync-now" ${uiState.busy ? 'disabled' : ''}>刷新状态</button>
      </div>
      <div class="fqg-muted" style="margin-top:8px;">更新不会清除您的成员凭证与历史数据，完成后将自动同步解锁。</div>
    </div>
  `;
}

function renderUpdateBanner(data) {
  const meta = data?.updateMeta;
  const enf = data?.updateEnforcement || {};
  const parts = [];
  if (enf.forceUpdate && enf.minRequiredVersion && data?.config?.role === 'master' && data?.pluginVersion && data.pluginVersion < enf.minRequiredVersion) {
    parts.push(`
      <div class="fqg-banner danger">
        <div class="fqg-split">
          <strong>当前母号版本 ${esc(fmtVersion(data.pluginVersion))} 低于已推送的最低版本 ${esc(fmtVersion(enf.minRequiredVersion))}</strong>
          <button class="fqg-btn small primary" data-action="apply-force-update" ${uiState.busy ? 'disabled' : ''}>${uiState.busy ? '更新中...' : '立即热更新'}</button>
        </div>
      </div>
    `);
  }
  if (meta?.hasUpdate) {
    const sha = meta.remoteSha ? ` · ${meta.remoteSha}` : '';
    const msg = meta.commitMessage ? `<div class="fqg-muted" style="margin-top:4px;">更新内容：${esc(meta.commitMessage)}</div>` : '';
    parts.push(`
      <div class="fqg-banner info">
        <div class="fqg-split">
          <strong>发现新版本 ${esc(fmtVersion(meta.remoteVersion))}（当前 ${esc(fmtVersion(data.pluginVersion || meta.localVersion))}${esc(sha)}）</strong>
          <button class="fqg-btn small primary" data-action="apply-update" ${uiState.busy ? 'disabled' : ''}>${uiState.busy ? '更新中...' : '一键热更新'}</button>
        </div>
        ${msg}
      </div>
    `);
  }
  return parts.join('');
}

function renderSetupView() {
  const isMaster = uiState.setupTab === 'master';
  return `
    <div class="fqg-header">
      <div class="fqg-brand">
        <div class="fqg-logo">FQ</div>
        <div>
          <h1 class="fqg-title">Family Quota Guard</h1>
          <p class="fqg-subtitle">Google 家庭组周额度云端同步与阈值拦截插件</p>
        </div>
      </div>
      <div class="fqg-actions">
        <span class="fqg-badge">${esc(fmtVersion(uiState.data?.pluginVersion || '1.3.6'))}</span>
        <button class="fqg-btn small" data-action="check-update" ${uiState.busy ? 'disabled' : ''}>检查更新</button>
        <span class="fqg-badge warn">未配置</span>
      </div>
    </div>

    ${renderUpdateBanner(uiState.data)}
    ${uiState.error ? `<div class="fqg-banner danger">${esc(uiState.error)}</div>` : ''}

    <div class="fqg-tabs">
      <button class="fqg-tab ${isMaster ? 'active' : ''}" data-action="setup-tab" data-tab="master">我是母号（创建家庭组）</button>
      <button class="fqg-tab ${!isMaster ? 'active' : ''}" data-action="setup-tab" data-tab="member">我是成员（加入家庭组）</button>
    </div>

    ${isMaster ? `
      <div class="fqg-card">
        <div class="fqg-form-grid">
          <div class="fqg-field">
            <label>Cloudflare Worker 地址 *</label>
            <input id="m-worker-url" class="fqg-input" value="${esc(uiState.data?.config?.workerUrl || '')}" placeholder="https://family-quota-guard-sync.xxx.workers.dev" />
          </div>
          <div class="fqg-field">
            <label>家庭组名称</label>
            <input id="m-family-name" class="fqg-input" value="我的家庭组" />
          </div>
          <div class="fqg-field">
            <label>母号显示名称</label>
            <input id="m-display-name" class="fqg-input" value="母号管理员" />
          </div>
          <div class="fqg-field">
            <label>计费统计模式</label>
            <select id="m-mode" class="fqg-select">
              <option value="shared_pool">共享家庭周额度池（推荐，100% 真实额度全额分配）</option>
              <option value="individual">独立周额度模式</option>
            </select>
          </div>
          <div class="fqg-field">
            <label>离线拦截策略</label>
            <select id="m-offline-mode" class="fqg-select">
              <option value="grace_strict">宽限期 + 严格拦截（推荐）</option>
              <option value="strict">立即严格拦截</option>
              <option value="cache_only">离线缓存模式</option>
            </select>
          </div>
          <div class="fqg-field">
            <label>离线宽限时间 (分钟)</label>
            <input id="m-grace-min" type="number" min="0" max="1440" class="fqg-input" value="10" />
          </div>
          <div class="fqg-field">
            <label>BOOTSTRAP_SECRET（可选）</label>
            <input id="m-bootstrap-secret" type="password" class="fqg-input" placeholder="如未在 Worker 配置可留空" />
          </div>
        </div>
        <button class="fqg-btn primary" data-action="submit-master" ${uiState.busy ? 'disabled' : ''}>
          ${uiState.busy ? '正在初始化并采集快照...' : '创建家庭组并初始化母号'}
        </button>
      </div>

      <details class="fqg-details">
        <summary>还没有部署 Cloudflare Worker？查看 3 步免费部署指南</summary>
        <p class="fqg-muted" style="margin:8px 0 4px;">本项目使用 SQLite Durable Objects，完全免费运行于 Cloudflare Workers Free 套餐（100,000 请求/天，无需创建 KV/D1）。</p>
        <pre>cd %USERPROFILE%\\.gemini\\config\\plugins\\family-quota-guard\\cloudflare-worker
npx wrangler login
npx wrangler deploy</pre>
        <p class="fqg-muted">部署完成后将终端输出的 <code>https://...workers.dev</code> 链接粘贴到上方即可。可选执行 <code>npx wrangler secret put BOOTSTRAP_SECRET</code> 设置建组口令。</p>
      </details>
    ` : `
      <div class="fqg-card">
        <div class="fqg-form-grid">
          <div class="fqg-field">
            <label>成员显示名称 *</label>
            <input id="j-display-name" class="fqg-input" placeholder="例如：弟弟 / 客厅电脑" />
          </div>
        </div>
        <div class="fqg-field" style="margin-bottom:10px;">
          <label>一键加入令牌（母号生成的 fqg1:...）*</label>
          <textarea id="j-token" class="fqg-textarea" placeholder="fqg1:..."></textarea>
        </div>
        <button class="fqg-btn primary" data-action="submit-join" ${uiState.busy ? 'disabled' : ''}>
          ${uiState.busy ? '正在加入家庭组...' : '加入家庭组并开启额度同步'}
        </button>
      </div>
    `}
  `;
}

function renderMemberRow(m, policy, masterVersion) {
  const g = m.usage?.gemini || {};
  const t = m.usage?.thirdParty || {};
  const gBaseLim = m.limits?.gemini;
  const tBaseLim = m.limits?.thirdParty;
  const gLim = m.effectiveLimits && m.effectiveLimits.gemini !== undefined ? m.effectiveLimits.gemini : gBaseLim;
  const tLim = m.effectiveLimits && m.effectiveLimits.thirdParty !== undefined ? m.effectiveLimits.thirdParty : tBaseLim;
  const gUsedDisplay = typeof g.personalUsedPct === 'number' ? g.personalUsedPct : (g.usedPct || 0);
  const tUsedDisplay = typeof t.personalUsedPct === 'number' ? t.personalUsedPct : (t.usedPct || 0);
  const gRatio = typeof gLim === 'number' && gLim > 0 ? Math.min(100, (gUsedDisplay / gLim) * 100) : Math.min(100, gUsedDisplay);
  const tRatio = typeof tLim === 'number' && tLim > 0 ? Math.min(100, (tUsedDisplay / tLim) * 100) : Math.min(100, tUsedDisplay);
  const online = onlineStatus(m.lastSeenAt);
  const isEditing = uiState.editingMemberId === m.memberId;
  const removeKey = `remove:${m.memberId}`;
  const isConfirmRemove = uiState.confirmActionKey === removeKey;

  const gTokens = (g.tokens?.input || 0) + (g.tokens?.output || 0);
  const tTokens = (t.tokens?.input || 0) + (t.tokens?.output || 0);
  const makeFlowTags = (u) => {
    const tags = [];
    if ((u.giftedInPct || 0) > 0) tags.push(`<span class="fqg-contrib-tag in">受赠 +${Number(u.giftedInPct).toFixed(2).replace(/\.?0+$/, '')}%</span>`);
    if ((u.giftedOutPct || 0) > 0) tags.push(`<span class="fqg-contrib-tag out">赠出 -${Number(u.giftedOutPct).toFixed(2).replace(/\.?0+$/, '')}%</span>`);
    if ((u.contributedToFreePoolPct || 0) > 0) tags.push(`<span class="fqg-contrib-tag out">贡献 -${Number(u.contributedToFreePoolPct).toFixed(2).replace(/\.?0+$/, '')}%</span>`);
    if ((u.freePoolUsedPct || 0) > 0) tags.push(`<span class="fqg-contrib-tag in">自由池已用 ${fmtPct(u.freePoolUsedPct)}</span>`);
    return tags.join(' ');
  };

  return `
    <div class="fqg-member-card">
      <div class="fqg-member-top">
        <div class="fqg-member-name">
          <span>${esc(m.displayName)}</span>
          ${m.role === 'master' ? '<span class="fqg-badge info">母号</span>' : '<span class="fqg-badge">成员</span>'}
          ${m.clientVersion ? `<span class="fqg-badge ${masterVersion && m.clientVersion !== masterVersion ? 'warn' : ''}" title="${masterVersion && m.clientVersion !== masterVersion ? '成员插件版本与母号不一致，建议升级最新成员包' : '插件版本'}">${esc(fmtVersion(m.clientVersion))}</span>` : ''}
          ${m.updateRequired ? `<span class="fqg-badge danger">需强制更新 ${m.minRequiredVersion ? esc(fmtVersion(m.minRequiredVersion)) : ''}</span>` : ''}
          ${m.paused ? '<span class="fqg-badge danger">已暂停</span>' : ''}
          ${(m.blockedBuckets || []).length > 0 && !m.paused ? `<span class="fqg-badge danger">已拦截(${m.blockedBuckets.map((x) => x === 'gemini' ? 'Gemini' : '3P').join('/')})</span>` : ''}
          <span class="fqg-badge ${online.cls}"><span class="fqg-dot"></span>${esc(online.label)}</span>
        </div>
        <div class="fqg-actions">
          <button class="fqg-btn small" data-action="edit-member" data-id="${esc(m.memberId)}">${isEditing ? '收起' : '调整阈值'}</button>
          ${m.role !== 'master' ? `
            <button class="fqg-btn small" data-action="toggle-pause" data-id="${esc(m.memberId)}" data-paused="${m.paused ? '1' : '0'}" ${uiState.busy ? 'disabled' : ''}>
              ${m.paused ? '恢复' : '暂停'}
            </button>
          ` : ''}
          ${m.role !== 'master' ? `
            <button class="fqg-btn small danger" data-action="remove-member" data-id="${esc(m.memberId)}" ${uiState.busy ? 'disabled' : ''}>
              ${isConfirmRemove ? '确认移除？' : '移除'}
            </button>
          ` : ''}
        </div>
      </div>

      <div class="fqg-member-bars">
        <div class="fqg-member-metric">
          ${renderRingGauge({
            pct: gLim === 0 ? 100 : gRatio,
            size: 46,
            stroke: 5,
            tone: usageRingTone(gRatio, g.blocked, Boolean(g.freePoolActive)),
            centerMain: fmtShortPct(gUsedDisplay),
          })}
          <div class="fqg-member-metric-info">
            <div class="fqg-row-meta">
              <span>Gemini 周用量</span>
              <span class="fqg-muted">${fmtTokens(gTokens)} tok</span>
            </div>
            <div style="font-size:12px;">
              <strong>${fmtPct(gUsedDisplay)}</strong> / ${fmtLimit(gLim)}${gLim !== gBaseLim && gBaseLim !== null ? ` <span class="fqg-muted">(基础 ${fmtLimit(gBaseLim)})</span>` : ''}${(g.arbitratedUsedPct || 0) > 0 ? ` <span class="fqg-arb-tag" title="其中包含管理员手动仲裁平摊的未归因额度">含仲裁 ${fmtPct(g.arbitratedUsedPct)}</span>` : ''} ${makeFlowTags(g)}
            </div>
          </div>
        </div>
        <div class="fqg-member-metric">
          ${renderRingGauge({
            pct: tLim === 0 ? 100 : tRatio,
            size: 46,
            stroke: 5,
            tone: usageRingTone(tRatio, t.blocked, Boolean(t.freePoolActive)),
            centerMain: fmtShortPct(tUsedDisplay),
          })}
          <div class="fqg-member-metric-info">
            <div class="fqg-row-meta">
              <span>Claude / GPT 3P</span>
              <span class="fqg-muted">${fmtTokens(tTokens)} tok</span>
            </div>
            <div style="font-size:12px;">
              <strong>${fmtPct(tUsedDisplay)}</strong> / ${fmtLimit(tLim)}${tLim !== tBaseLim && tBaseLim !== null ? ` <span class="fqg-muted">(基础 ${fmtLimit(tBaseLim)})</span>` : ''}${(t.arbitratedUsedPct || 0) > 0 ? ` <span class="fqg-arb-tag" title="其中包含管理员手动仲裁平摊的未归因额度">含仲裁 ${fmtPct(t.arbitratedUsedPct)}</span>` : ''} ${makeFlowTags(t)}
            </div>
          </div>
        </div>
      </div>

      ${m.note ? `<div class="fqg-muted">备注：${esc(m.note)}</div>` : ''}

      ${isEditing ? `
        <div class="fqg-inline-edit">
          <div class="fqg-field" style="flex:1;min-width:120px;">
            <label>显示名称</label>
            <input id="em-name-${esc(m.memberId)}" class="fqg-input" value="${esc(m.displayName)}" />
          </div>
          <div class="fqg-field" style="width:130px;">
            <label>Gemini 基础上限 % (留空不限)</label>
            <input id="em-g-${esc(m.memberId)}" type="number" min="0" max="100" step="0.5" class="fqg-input" value="${gBaseLim ?? ''}" placeholder="不限" />
          </div>
          <div class="fqg-field" style="width:140px;">
            <label>Claude/GPT 基础上限 % (0=禁止)</label>
            <input id="em-t-${esc(m.memberId)}" type="number" min="0" max="100" step="0.5" class="fqg-input" value="${tBaseLim ?? ''}" placeholder="不限" />
          </div>
          <button class="fqg-btn primary small" data-action="save-member" data-id="${esc(m.memberId)}" ${uiState.busy ? 'disabled' : ''}>保存</button>
        </div>
      ` : ''}
    </div>
  `;
}

function renderMasterInvites(data) {
  const invites = data.invites || [];
  const inactiveInvites = invites.filter((inv) => !inv.active);
  const latest = uiState.lastCreatedInvite;
  const clearInvKey = 'clear-inactive-invites';
  return `
    <div class="fqg-card" style="margin-bottom:12px;">
      <h3 class="fqg-card-title" style="margin-bottom:8px;">生成成员邀请令牌</h3>
      <div class="fqg-form-grid">
        <div class="fqg-field">
          <label>备注标签（如：哥哥笔记本）</label>
          <input id="inv-label" class="fqg-input" placeholder="成员设备或昵称" />
        </div>
        <div class="fqg-field">
          <label>Gemini 周上限 %（留空不限）</label>
          <input id="inv-g" type="number" min="0" max="100" step="0.5" class="fqg-input" value="30" />
        </div>
        <div class="fqg-field">
          <label>Claude/GPT 周上限 %（0=禁止）</label>
          <input id="inv-t" type="number" min="0" max="100" step="0.5" class="fqg-input" value="20" />
        </div>
        <div class="fqg-field">
          <label>有效期（小时）</label>
          <input id="inv-hours" type="number" min="1" max="2160" class="fqg-input" value="168" />
        </div>
        <div class="fqg-field">
          <label>最大使用次数</label>
          <input id="inv-uses" type="number" min="1" max="50" class="fqg-input" value="1" />
        </div>
      </div>
      <button class="fqg-btn primary" data-action="create-invite" ${uiState.busy ? 'disabled' : ''}>生成邀请令牌</button>
    </div>

    ${latest ? `
      <div class="fqg-banner info">
        <div class="fqg-split" style="margin-bottom:6px;">
          <strong>新邀请已生成：${esc(latest.code)}</strong>
          <button class="fqg-btn small primary" data-action="copy-text" data-text="${esc(latest.joinToken)}" data-label="已复制加入令牌">复制 fqg1 令牌</button>
        </div>
        <div class="fqg-codebox">${esc(latest.joinToken)}</div>
        <div class="fqg-muted" style="margin-top:6px;">将上方令牌发给家庭成员：对方安装本插件后，打开 Family Quota Guard → 「我是成员」粘贴即可一键接入。</div>
      </div>
    ` : ''}

    <div class="fqg-card">
      <div class="fqg-card-head">
        <h3 class="fqg-card-title">邀请列表 (${invites.length}${inactiveInvites.length > 0 ? ` · ${inactiveInvites.length} 个失效` : ''})</h3>
        ${inactiveInvites.length > 0 ? `
          <button class="fqg-btn small danger" data-action="clear-inactive-invites" ${uiState.busy ? 'disabled' : ''}>
            ${uiState.confirmActionKey === clearInvKey ? `确认清理 ${inactiveInvites.length} 个？` : `清理失效令牌 (${inactiveInvites.length})`}
          </button>
        ` : ''}
      </div>
      ${invites.length === 0 ? '<div class="fqg-empty">暂无邀请记录</div>' : `
        <div class="fqg-list">
          ${invites.map((inv) => {
            const statusLabel = inv.revoked
              ? '已吊销'
              : (inv.active ? '有效' : (inv.status === 'exhausted' || inv.usedCount >= inv.maxUses ? '已用尽' : '已过期'));
            return `
            <div class="fqg-list-item">
              <div class="fqg-split">
                <div>
                  <strong>${esc(inv.code)}</strong> ${inv.label ? `<span class="fqg-muted">· ${esc(inv.label)}</span>` : ''}
                  <span class="fqg-badge ${inv.active ? 'ok' : 'warn'}" style="margin-left:6px;">${statusLabel}</span>
                </div>
                <div class="fqg-actions">
                  ${inv.active ? `<button class="fqg-btn small" data-action="copy-text" data-text="${esc(inv.joinToken)}" data-label="已复制加入令牌">复制令牌</button>` : ''}
                  ${inv.active ? `<button class="fqg-btn small danger" data-action="revoke-invite" data-code="${esc(inv.code)}" ${uiState.busy ? 'disabled' : ''}>吊销</button>` : ''}
                  ${!inv.active ? `<button class="fqg-btn small danger" data-action="remove-invite" data-code="${esc(inv.code)}" ${uiState.busy ? 'disabled' : ''}>移除</button>` : ''}
                </div>
              </div>
              <div class="fqg-muted" style="margin-top:4px;">
                Gemini: ${fmtLimit(inv.geminiWeeklyLimitPct)} · 3P: ${fmtLimit(inv.thirdPartyWeeklyLimitPct)} · 已用 ${inv.usedCount}/${inv.maxUses} · 过期：${fmtTime(inv.expiresAt)}
              </div>
            </div>
          `;
          }).join('')}
        </div>
      `}
    </div>
  `;
}

function renderMasterPolicy(data) {
  const p = data.policy || {};
  const floor = p.reserveFloorPct || { gemini: 20, thirdParty: 20 };
  const off = p.offlinePolicy || { mode: 'grace_strict', graceMinutes: 10 };
  const rel = p.resetReleasePolicy || {
    noticeHoursBeforeReset: 4,
    freePoolEnabled: true,
    freePoolHoursBeforeReset: 4,
    freePoolIncludeReserveFloor: true,
    freePoolAllowZeroCapMembers: true,
  };
  const up = p.updatePolicy || {};
  if (!uiState.pushUpdate.initialized) {
    uiState.pushUpdate.minVersion = up.minRequiredVersion || data.pluginVersion || '1.3.6';
    uiState.pushUpdate.forceUpdate = up.forceUpdate !== undefined ? Boolean(up.forceUpdate) : true;
    uiState.pushUpdate.message = up.updateMessage || '';
    uiState.pushUpdate.initialized = true;
  }
  const events = data.events || [];
  const anomalies = data.anomalies || [];
  const history = data.history || [];

  return `
    <div class="fqg-card fqg-update-push-card" style="margin-bottom:12px;">
      <div class="fqg-card-head">
        <div>
          <h3 class="fqg-card-title">热更新推送与强制更新设置</h3>
          <div class="fqg-muted">开启强制更新后，低于最低版本的子成员将被拦截（含 v1.3.1 旧版），在面板完成一键热更新后自动解锁。</div>
        </div>
        <span class="fqg-badge ${up.forceUpdate ? 'danger' : 'ok'}">${up.forceUpdate ? `强制 >= ${esc(fmtVersion(up.minRequiredVersion))}` : '未开启强制'}</span>
      </div>
      <div class="fqg-form-grid">
        <div class="fqg-field">
          <label>最低要求版本号</label>
          <div style="display:flex;gap:6px;">
            <input id="up-min-version" class="fqg-input" value="${esc(uiState.pushUpdate.minVersion)}" placeholder="例如 1.3.3" />
            <button type="button" class="fqg-btn small" data-action="up-fill-current" style="white-space:nowrap;">当前版本</button>
          </div>
        </div>
        <div class="fqg-field">
          <label>更新说明（向成员展示）</label>
          <input id="up-message" class="fqg-input" maxlength="200" value="${esc(uiState.pushUpdate.message)}" placeholder="例如：新增贡献剩余额度与定向赠予功能" />
        </div>
      </div>
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;color:var(--fg-2);">
          <input id="up-force-toggle" type="checkbox" ${uiState.pushUpdate.forceUpdate ? 'checked' : ''} />
          强制更新后使用（拦截低版本子成员）
        </label>
        <div class="fqg-actions">
          <button class="fqg-btn small" data-action="push-latest-remote" ${uiState.busy ? 'disabled' : ''}>拉取远端最新版并推送</button>
          ${up.forceUpdate ? `<button class="fqg-btn small" data-action="clear-force-update" ${uiState.busy ? 'disabled' : ''}>关闭强制更新</button>` : ''}
          <button class="fqg-btn primary small" data-action="push-force-update" ${uiState.busy ? 'disabled' : ''}>推送热更新（强制更新后使用）</button>
        </div>
      </div>
      ${up.pushedAt ? `<div class="fqg-muted" style="margin-top:6px;">上次推送：${esc(fmtTime(up.pushedAt))} · 操作人：${esc(up.pushedBy || '母号')}</div>` : ''}
    </div>

    <div class="fqg-card" style="margin-bottom:12px;">
      <h3 class="fqg-card-title" style="margin-bottom:8px;">全局管控策略</h3>
      <div class="fqg-form-grid">
        <div class="fqg-field">
          <label>家庭组名称</label>
          <input id="p-family-name" class="fqg-input" value="${esc(p.familyName || '我的家庭组')}" />
        </div>
        <div class="fqg-field">
          <label>计费模式</label>
          <select id="p-mode" class="fqg-select">
            <option value="shared_pool" ${p.mode === 'shared_pool' ? 'selected' : ''}>共享家庭周额度池（100% 真实额度）</option>
            <option value="individual" ${p.mode === 'individual' ? 'selected' : ''}>独立周额度模式</option>
          </select>
        </div>
        <div class="fqg-field">
          <label>离线策略</label>
          <select id="p-offline-mode" class="fqg-select">
            <option value="grace_strict" ${off.mode === 'grace_strict' ? 'selected' : ''}>宽限期 + 严格拦截</option>
            <option value="strict" ${off.mode === 'strict' ? 'selected' : ''}>立即严格拦截</option>
            <option value="cache_only" ${off.mode === 'cache_only' ? 'selected' : ''}>仅本地缓存拦截</option>
          </select>
        </div>
        <div class="fqg-field">
          <label>宽限时间（分钟）</label>
          <input id="p-grace-min" type="number" min="0" max="1440" class="fqg-input" value="${off.graceMinutes ?? 10}" />
        </div>
        <div class="fqg-field">
          <label>周额度重置前消息提示（小时，0=关闭）</label>
          <input id="p-notice-hours" type="number" min="0" max="48" step="0.5" class="fqg-input" value="${rel.noticeHoursBeforeReset ?? 4}" />
        </div>
        <div class="fqg-field">
          <label>共享自由额度池开启时机（重置前小时）</label>
          <input id="p-freepool-hours" type="number" min="0" max="48" step="0.5" class="fqg-input" value="${rel.freePoolHoursBeforeReset ?? 4}" />
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;font-size:12px;color:var(--fg-2);">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input id="p-freepool-enabled" type="checkbox" ${rel.freePoolEnabled !== false ? 'checked' : ''} />
          临近重置时自动将剩余额度分配至「共享自由额度池」（全员可用）
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input id="p-freepool-zerocap" type="checkbox" ${rel.freePoolAllowZeroCapMembers !== false ? 'checked' : ''} />
          允许个人上限设为 0% 的成员使用自由额度池
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input id="p-master-self-block" type="checkbox" ${p.allowMasterSelfBlock ? 'checked' : ''} />
          允许母号也受自身设置的成员阈值限制（与成员共同按 100% 真实额度分配）
        </label>
      </div>
      <button class="fqg-btn primary" data-action="save-policy" ${uiState.busy ? 'disabled' : ''}>保存全局策略</button>
    </div>

    ${anomalies.length > 0 ? `
      <div class="fqg-card" style="margin-bottom:12px;">
        <h3 class="fqg-card-title" style="margin-bottom:8px;">异常告警 (${anomalies.length})</h3>
        <div class="fqg-list">
          ${anomalies.slice(0, 10).map((a) => {
            const canArb = !a.resolvedAt && a.type === 'unattributed_drop' && p.mode === 'shared_pool' && Number(data.poolState?.[a.bucket]?.unattributedUsedPct || 0) > 0;
            return `
              <div class="fqg-list-item" style="border-color:${a.resolvedAt ? 'var(--bd-success)' : 'var(--bd-warning)'};">
                <div class="fqg-split">
                  <div style="flex:1;min-width:180px;">${esc(a.message)}</div>
                  <div class="fqg-actions">
                    ${a.resolvedAt ? '<span class="fqg-badge ok">已仲裁处理</span>' : ''}
                    ${canArb ? `<button class="fqg-btn small warn" data-action="open-arbitrate" data-bucket="${esc(a.bucket)}">去仲裁</button>` : ''}
                  </div>
                </div>
                <div class="fqg-muted" style="margin-top:4px;">
                  ${esc(fmtTime(a.timestamp))} · 检测端：${esc(a.detectedBy || '系统')}${a.resolvedAt ? ` · 处理人：${esc(a.resolvedBy || '母号')} (${esc(fmtTime(a.resolvedAt))})` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : ''}

    <div class="fqg-card" style="margin-bottom:12px;">
      <h3 class="fqg-card-title" style="margin-bottom:8px;">近期审计日志</h3>
      ${events.length === 0 ? '<div class="fqg-empty">暂无事件记录</div>' : `
        <div class="fqg-list">
          ${events.slice(0, 15).map((e) => `
            <div class="fqg-list-item">
              <div>${esc(e.message)}</div>
              <div class="fqg-muted">${esc(fmtTime(e.timestamp))} · ${esc(e.type)}</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>

    ${history.length > 0 ? `
      <div class="fqg-card">
        <h3 class="fqg-card-title" style="margin-bottom:8px;">历史周周期归档 (${history.length})</h3>
        <div class="fqg-list">
          ${history.slice(0, 6).map((h) => {
            const latestActiveForBucket = history.find((x) => x.bucket === h.bucket && !x.undoneAt);
            const canUndo =
              latestActiveForBucket === h &&
              !h.undoneAt &&
              h.reason === 'bonus_reset' &&
              p.mode === 'shared_pool' &&
              Boolean(h.previousCycleResetTime && data.poolState?.[h.bucket]?.cycleResetTime && h.previousCycleResetTime === data.poolState[h.bucket].cycleResetTime);
            const undoKey = `undo-rollover:${h.bucket}`;
            const isConfirmUndo = uiState.confirmActionKey === undoKey;
            const prevPctTxt = typeof h.previousRemainingFraction === 'number' ? fmtPct(h.previousRemainingFraction * 100) : null;
            const newPctTxt = typeof h.newRemainingFraction === 'number' ? fmtPct(h.newRemainingFraction * 100) : null;
            const reasonBadge = h.undoneAt
              ? '<span class="fqg-badge">已撤销</span>'
              : (h.reason === 'bonus_reset'
                  ? '<span class="fqg-badge warn">非自然/重置卡重置</span>'
                  : '<span class="fqg-badge ok">自然周刷新</span>');
            return `
              <div class="fqg-list-item">
                <div class="fqg-split">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong>${h.bucket === 'thirdParty' ? 'Claude/GPT 3P' : 'Gemini'} 周期结束</strong>
                    ${reasonBadge}
                  </div>
                  <div class="fqg-actions" style="gap:6px;">
                    ${canUndo ? `<button class="fqg-btn small warn" data-action="undo-rollover" data-bucket="${esc(h.bucket)}" ${uiState.busy ? 'disabled' : ''}>${isConfirmUndo ? '确认撤销误重置？' : '撤销误重置并校准'}</button>` : ''}
                    <span class="fqg-muted">${esc(fmtTime(h.endedAt))}</span>
                  </div>
                </div>
                <div class="fqg-muted" style="margin-top:4px;">
                  ${prevPctTxt !== null && newPctTxt !== null ? `余量：${prevPctTxt} → ${newPctTxt} · ` : ''}无归因：${fmtPct(h.unattributedUsedPct || 0)} · 成员归档：${(h.members || []).map((x) => `${esc(x.displayName)} ${fmtPct(x.attributedUsedPct)}`).join(' / ')}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : ''}
  `;
}

function renderMasterView(data) {
  const p = data.policy || {};
  const pool = data.poolState || {};
  const members = data.members || [];
  const anomalies = data.anomalies || [];
  const recentAnom = anomalies.find((a) => !a.resolvedAt);
  const canArbRecent = recentAnom && recentAnom.type === 'unattributed_drop' && p.mode === 'shared_pool' && Number(pool[recentAnom.bucket]?.unattributedUsedPct || 0) > 0;
  const offlineAlertMembers = members.filter((m) => m.role !== 'master' && m.lastSeenAt && (Date.now() - Date.parse(m.lastSeenAt)) > 15 * 60000);
  const outdatedMembers = members.filter((m) => m.role !== 'master' && m.updateRequired);
  const anyFreeActive = Boolean(pool.gemini?.freePool?.active || pool.thirdParty?.freePool?.active);
  const disconnectKey = 'disconnect';

  return `
    <div class="fqg-header">
      <div class="fqg-brand">
        <div class="fqg-logo">FQ</div>
        <div>
          <h1 class="fqg-title">${esc(p.familyName || '我的家庭组')}</h1>
          <p class="fqg-subtitle">ID: ${esc(data.config?.familyId || '')} · 上次同步: ${esc(fmtTime(data.syncMeta?.lastSuccessfulSyncAt))}</p>
        </div>
      </div>
      <div class="fqg-actions">
        <span class="fqg-badge">${esc(fmtVersion(data.pluginVersion || '1.3.6'))}</span>
        <button class="fqg-btn small" data-action="check-update" ${uiState.busy ? 'disabled' : ''}>检查更新</button>
        ${p.mode === 'shared_pool' ? `<button class="fqg-btn small" data-action="toggle-contribute" ${uiState.busy ? 'disabled' : ''}>${uiState.contribute.open ? '收起贡献' : '贡献/赠予额度'}</button>` : ''}
        <span class="fqg-badge info">母号管理</span>
        <span class="fqg-badge">${p.mode === 'individual' ? '独立额度' : '共享周额度池'}</span>
        <button class="fqg-btn small primary" data-action="sync-now" ${uiState.busy ? 'disabled' : ''}>${uiState.busy ? '同步中...' : '立即同步'}</button>
        <button class="fqg-btn small danger" data-action="disconnect" ${uiState.busy ? 'disabled' : ''}>${uiState.confirmActionKey === disconnectKey ? '确认断开？' : '断开'}</button>
      </div>
    </div>

    ${renderUpdateBanner(data)}
    ${uiState.error ? `<div class="fqg-banner danger">${esc(uiState.error)}</div>` : ''}
    ${data.syncMeta?.lastSyncError ? `<div class="fqg-banner">同步警告：${esc(data.syncMeta.lastSyncError)}</div>` : ''}
    ${outdatedMembers.length > 0 ? `<div class="fqg-banner danger">有 ${outdatedMembers.length} 位成员版本低于强制要求，已被拦截待热更新：${outdatedMembers.map((m) => `${esc(m.displayName)}(${esc(fmtVersion(m.clientVersion || '未知'))})`).join('、')}</div>` : ''}
    ${recentAnom ? `
      <div class="fqg-banner">
        <div class="fqg-split">
          <span>⚠️ 最新异常：${esc(recentAnom.message)}</span>
          ${canArbRecent ? `<button class="fqg-btn small warn" data-action="open-arbitrate" data-bucket="${esc(recentAnom.bucket)}">仲裁平摊</button>` : ''}
        </div>
      </div>
    ` : ''}
    ${offlineAlertMembers.length > 0 ? `<div class="fqg-banner">有 ${offlineAlertMembers.length} 位成员超过 15 分钟未上报心跳：${offlineAlertMembers.map((m) => esc(m.displayName)).join('、')}</div>` : ''}

    ${anyFreeActive ? renderResetFreePoolSection(data) : ''}

    <div class="fqg-grid">
      ${renderPoolCard('Gemini 周额度池', pool.gemini, p.mode, { bucketKey: 'gemini', isMaster: true, allocation: data.allocationSummary?.gemini })}
      ${renderPoolCard('Claude / GPT 3P 周额度池', pool.thirdParty, p.mode, { bucketKey: 'thirdParty', isMaster: true, allocation: data.allocationSummary?.thirdParty })}
    </div>

    ${renderMasterFiveHourSection(data)}

    ${!anyFreeActive ? renderResetFreePoolSection(data) : ''}

    ${p.mode === 'shared_pool' && uiState.contribute.open ? renderContributePanel(data, { collapsible: true }) : ''}

    ${p.mode === 'shared_pool' && uiState.arbitrate.open ? renderArbitrationPanel(data) : ''}

    <div class="fqg-tabs">
      <button class="fqg-tab ${uiState.masterTab === 'members' ? 'active' : ''}" data-action="master-tab" data-tab="members">成员管控 (${members.length})</button>
      <button class="fqg-tab ${uiState.masterTab === 'invites' ? 'active' : ''}" data-action="master-tab" data-tab="invites">邀请与成员包</button>
      <button class="fqg-tab ${uiState.masterTab === 'policy' ? 'active' : ''}" data-action="master-tab" data-tab="policy">全局策略与审计</button>
    </div>

    ${uiState.masterTab === 'members' ? `
      <div class="fqg-member-list">
        ${members.map((m) => renderMemberRow(m, p, data.pluginVersion)).join('')}
      </div>
    ` : ''}
    ${uiState.masterTab === 'invites' ? renderMasterInvites(data) : ''}
    ${uiState.masterTab === 'policy' ? renderMasterPolicy(data) : ''}
  `;
}

function renderMemberView(data) {
  const p = data.policy || {};
  const pool = data.poolState || {};
  const self = data.memberState || {};
  const decision = data.decision || { allowed: true };
  const enf = data.updateEnforcement || {};
  const g = self.usage?.gemini || {};
  const t = self.usage?.thirdParty || {};
  const gBaseLim = self.limits?.gemini;
  const tBaseLim = self.limits?.thirdParty;
  const gLim = self.effectiveLimits && self.effectiveLimits.gemini !== undefined ? self.effectiveLimits.gemini : gBaseLim;
  const tLim = self.effectiveLimits && self.effectiveLimits.thirdParty !== undefined ? self.effectiveLimits.thirdParty : tBaseLim;
  const gUsedDisplay = typeof g.personalUsedPct === 'number' ? g.personalUsedPct : (g.usedPct || 0);
  const tUsedDisplay = typeof t.personalUsedPct === 'number' ? t.personalUsedPct : (t.usedPct || 0);
  const gRemDisplay = typeof g.remainingPersonalPct === 'number'
    ? g.remainingPersonalPct
    : (typeof gLim === 'number' ? Math.max(0, gLim - gUsedDisplay) : null);
  const tRemDisplay = typeof t.remainingPersonalPct === 'number'
    ? t.remainingPersonalPct
    : (typeof tLim === 'number' ? Math.max(0, tLim - tUsedDisplay) : null);
  const gRatio = typeof gLim === 'number' && gLim > 0 ? Math.min(100, (gUsedDisplay / gLim) * 100) : Math.min(100, gUsedDisplay);
  const tRatio = typeof tLim === 'number' && tLim > 0 ? Math.min(100, (tUsedDisplay / tLim) * 100) : Math.min(100, tUsedDisplay);

  const gFree = Boolean(pool.gemini?.freePool?.active);
  const tFree = Boolean(pool.thirdParty?.freePool?.active);
  const anyFree = gFree || tFree;

  const makeMemberTags = (u, baseLim, effLim) => {
    const tags = [];
    if (baseLim !== null && baseLim !== undefined && effLim !== baseLim) {
      tags.push(`<span class="fqg-muted">基础 ${fmtLimit(baseLim)}</span>`);
    }
    if ((u.giftedInPct || 0) > 0) tags.push(`<span class="fqg-contrib-tag in">受赠 +${Number(u.giftedInPct).toFixed(2).replace(/\.?0+$/, '')}%</span>`);
    if ((u.giftedOutPct || 0) > 0) tags.push(`<span class="fqg-contrib-tag out">赠出 -${Number(u.giftedOutPct).toFixed(2).replace(/\.?0+$/, '')}%</span>`);
    if ((u.contributedToFreePoolPct || 0) > 0) tags.push(`<span class="fqg-contrib-tag out">已贡献 -${Number(u.contributedToFreePoolPct).toFixed(2).replace(/\.?0+$/, '')}%</span>`);
    if ((u.freePoolUsedPct || 0) > 0) tags.push(`<span class="fqg-contrib-tag in">自由池已用 ${fmtPct(u.freePoolUsedPct)}</span>`);
    return tags.length > 0 ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;">${tags.join('')}</div>` : '';
  };

  let statusBadge = '<span class="fqg-badge ok">正常使用</span>';
  if (enf.required) statusBadge = '<span class="fqg-badge danger">需强制更新</span>';
  else if (self.paused) statusBadge = '<span class="fqg-badge danger">已暂停</span>';
  else if (data.syncMeta?.authRevoked || decision.code === 'MEMBER_REVOKED') statusBadge = '<span class="fqg-badge danger">令牌已失效</span>';
  else if (!decision.allowed && (decision.code === 'OFFLINE_GRACE_EXPIRED' || decision.code === 'OFFLINE_STRICT_BLOCK')) {
    statusBadge = anyFree
      ? '<span class="fqg-badge warn">同步超时 · 自由池可用</span>'
      : '<span class="fqg-badge danger">离线超时拦截</span>';
  }
  else if (!decision.allowed) statusBadge = '<span class="fqg-badge danger">已超额拦截</span>';
  else if (decision.inOfflineGrace) statusBadge = `<span class="fqg-badge warn">离线宽限中 (${decision.graceRemainingMinutes ?? 0}分钟)</span>`;
  else if (anyFree) statusBadge = '<span class="fqg-badge ok">自由额度池开放中</span>';

  const disconnectKey = 'disconnect';

  const headerHtml = `
    <div class="fqg-header">
      <div class="fqg-brand">
        <div class="fqg-logo">FQ</div>
        <div>
          <h1 class="fqg-title">${esc(p.familyName || '家庭组额度')} · ${esc(self.displayName || data.config?.displayName || '成员')}</h1>
          <p class="fqg-subtitle">上次同步: ${esc(fmtTime(data.syncMeta?.lastSuccessfulSyncAt))} · 待上传队列: ${data.syncMeta?.outboxCount || 0}</p>
        </div>
      </div>
      <div class="fqg-actions">
        <span class="fqg-badge">${esc(fmtVersion(data.pluginVersion || '1.3.6'))}</span>
        <button class="fqg-btn small" data-action="check-update" ${uiState.busy ? 'disabled' : ''}>检查更新</button>
        ${statusBadge}
        <button class="fqg-btn small primary" data-action="sync-now" ${uiState.busy ? 'disabled' : ''}>${uiState.busy ? '同步中...' : '立即同步'}</button>
        <button class="fqg-btn small danger" data-action="disconnect" ${uiState.busy ? 'disabled' : ''}>${uiState.confirmActionKey === disconnectKey ? '确认退出？' : '退出'}</button>
      </div>
    </div>
  `;

  if (enf.required) {
    return `${headerHtml}${uiState.error ? `<div class="fqg-banner danger">${esc(uiState.error)}</div>` : ''}${renderForceUpdateGate(data)}`;
  }

  return `
    ${headerHtml}
    ${renderUpdateBanner(data)}
    ${uiState.error ? `<div class="fqg-banner danger">${esc(uiState.error)}</div>` : ''}
    ${data.syncMeta?.lastSyncError && !data.syncMeta?.authRevoked ? `<div class="fqg-banner">同步警告：${esc(data.syncMeta.lastSyncError)}</div>` : ''}
    ${!decision.allowed ? `
      <div class="fqg-banner danger">
        <div class="fqg-split">
          <span style="flex:1;min-width:180px;">${esc(decision.reason)}</span>
          ${(data.syncMeta?.authRevoked || decision.code === 'MEMBER_REVOKED') ? `
            <button class="fqg-btn small danger" data-action="clear-revoked-token" ${uiState.busy ? 'disabled' : ''}>移除失效令牌并重新加入</button>
          ` : ''}
        </div>
      </div>
    ` : ''}
    ${decision.inOfflineGrace ? `<div class="fqg-banner">当前无法连接同步服务，已进入离线宽限模式（约剩余 ${decision.graceRemainingMinutes ?? 0} 分钟）。</div>` : ''}
    ${anyFree ? renderResetFreePoolSection(data) : ''}

    <div class="fqg-grid">
      <div class="fqg-card">
        <div class="fqg-card-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <h3 class="fqg-card-title">我的 Gemini 周额度</h3>
            ${gFree ? `<span class="fqg-badge ok">${pool.gemini?.freePool?.resetWindowActive ? '自由池开放中' : '成员贡献池可用'}</span>` : ''}
          </div>
          <span class="fqg-muted">有效上限：${fmtLimit(gLim)}</span>
        </div>
        <div class="fqg-ring-card-body">
          ${renderRingGauge({
            pct: gLim === 0 ? 100 : gRatio,
            size: 92,
            stroke: 8,
            tone: usageRingTone(gRatio, g.blocked, gFree),
            centerMain: fmtPct(gUsedDisplay),
            centerSub: gRemDisplay !== null ? `剩余 ${fmtShortPct(gRemDisplay)}` : (gFree ? '自由池中' : `上限 ${fmtLimit(gLim)}`),
          })}
          <div class="fqg-ring-card-info">
            <div class="fqg-kv-list">
              <div class="fqg-kv-row"><span class="fqg-muted">剩余可用</span><strong>${gRemDisplay !== null ? fmtPct(gRemDisplay) : '不限'}</strong></div>
              <div class="fqg-kv-row"><span class="fqg-muted">周重置</span><span>${esc(fmtCountdown(pool.gemini?.cycleResetTime))}</span></div>
              <div class="fqg-kv-row"><span class="fqg-muted">共享池剩余</span><strong>${fmtPct(pool.gemini?.remainingPct)}</strong></div>
              <div class="fqg-kv-row"><span class="fqg-muted">本周消耗</span><span>${fmtTokens((g.tokens?.input || 0) + (g.tokens?.output || 0))} · ${g.tokens?.turns || 0} 轮</span></div>
            </div>
            ${(g.arbitratedUsedPct || 0) > 0 ? `<div class="fqg-muted" style="margin-top:4px;">含仲裁平摊：${fmtPct(g.arbitratedUsedPct)}</div>` : ''}
            ${makeMemberTags(g, gBaseLim, gLim)}
          </div>
        </div>
      </div>

      <div class="fqg-card">
        <div class="fqg-card-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <h3 class="fqg-card-title">我的 Claude / GPT 3P 周额度</h3>
            ${tFree ? `<span class="fqg-badge ok">${pool.thirdParty?.freePool?.resetWindowActive ? '自由池开放中' : '成员贡献池可用'}</span>` : ''}
          </div>
          <span class="fqg-muted">有效上限：${fmtLimit(tLim)}</span>
        </div>
        <div class="fqg-ring-card-body">
          ${renderRingGauge({
            pct: tLim === 0 ? 100 : tRatio,
            size: 92,
            stroke: 8,
            tone: usageRingTone(tRatio, t.blocked, tFree),
            centerMain: fmtPct(tUsedDisplay),
            centerSub: tRemDisplay !== null ? `剩余 ${fmtShortPct(tRemDisplay)}` : (tFree ? '自由池中' : `上限 ${fmtLimit(tLim)}`),
          })}
          <div class="fqg-ring-card-info">
            <div class="fqg-kv-list">
              <div class="fqg-kv-row"><span class="fqg-muted">剩余可用</span><strong>${tRemDisplay !== null ? fmtPct(tRemDisplay) : '不限'}</strong></div>
              <div class="fqg-kv-row"><span class="fqg-muted">周重置</span><span>${esc(fmtCountdown(pool.thirdParty?.cycleResetTime))}</span></div>
              <div class="fqg-kv-row"><span class="fqg-muted">共享池剩余</span><strong>${fmtPct(pool.thirdParty?.remainingPct)}</strong></div>
              <div class="fqg-kv-row"><span class="fqg-muted">本周消耗</span><span>${fmtTokens((t.tokens?.input || 0) + (t.tokens?.output || 0))} · ${t.tokens?.turns || 0} 轮</span></div>
            </div>
            ${(t.arbitratedUsedPct || 0) > 0 ? `<div class="fqg-muted" style="margin-top:4px;">含仲裁平摊：${fmtPct(t.arbitratedUsedPct)}</div>` : ''}
            ${makeMemberTags(t, tBaseLim, tLim)}
          </div>
        </div>
      </div>
    </div>

    ${p.mode === 'shared_pool' ? renderContributePanel(data, { collapsible: false }) : ''}

    ${!anyFree ? renderResetFreePoolSection(data) : ''}
  `;
}

function render() {
  if (!uiState.data) {
    root.innerHTML = `<div class="fqg-loading">${uiState.error ? esc(uiState.error) : '正在连接 Family Quota Guard...'}</div>`;
    return;
  }
  if (!uiState.data.configured) {
    root.innerHTML = renderSetupView();
    return;
  }
  if (uiState.data.config?.role === 'master') {
    root.innerHTML = renderMasterView(uiState.data);
    return;
  }
  root.innerHTML = renderMemberView(uiState.data);
}

function parseOptionalLimit(val) {
  const s = String(val ?? '').trim();
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

root.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  try {
    if (action === 'setup-tab') {
      uiState.setupTab = btn.dataset.tab;
      uiState.error = '';
      render();
    } else if (action === 'master-tab') {
      uiState.masterTab = btn.dataset.tab;
      uiState.confirmActionKey = null;
      render();
    } else if (action === 'copy-text') {
      await copyText(btn.dataset.text || '', btn.dataset.label || '已复制');
    } else if (action === 'sync-now') {
      const res = await callAppTool('quota_app_sync_now', { collectUsage: true });
      const sr = res?.lastSyncResult;
      if (sr && !sr.ok) {
        showToast(`同步失败：${sr.syncError || '请检查网络连接'}`, true);
      } else if (sr?.rollovers?.length > 0) {
        const names = sr.rollovers.map((b) => (b === 'thirdParty' ? 'Claude/GPT 3P' : 'Gemini')).join('、');
        showToast(`同步完成：检测到 ${names} 额度重置，已重置家庭组全员用量`);
      } else if (sr?.usageError) {
        showToast(`已同步云端状态（本机额度采集失败：${sr.usageError}）`, true);
      } else if (sr?.usageCliMissing) {
        showToast('已同步云端最新额度状态（未检测到 agy CLI，共享池余量由母号自动校准）');
      } else {
        showToast('已同步最新额度状态');
      }
    } else if (action === 'clear-revoked-token') {
      uiState.confirmActionKey = null;
      await callAppTool('quota_app_disconnect', {});
      uiState.setupTab = 'member';
      showToast('已移除失效成员令牌，请粘贴新邀请令牌重新加入');
      render();
    } else if (action === 'submit-master') {
      const workerUrl = document.getElementById('m-worker-url').value.trim();
      if (!workerUrl) { showToast('请填写 Cloudflare Worker 地址', true); return; }
      await callAppTool('quota_app_setup_master', {
        workerUrl,
        familyName: document.getElementById('m-family-name').value.trim() || '我的家庭组',
        displayName: document.getElementById('m-display-name').value.trim() || '母号管理员',
        mode: document.getElementById('m-mode').value,
        geminiReserveFloorPct: 0,
        thirdPartyReserveFloorPct: 0,
        offlineMode: document.getElementById('m-offline-mode').value,
        graceMinutes: Number(document.getElementById('m-grace-min').value || 10),
        bootstrapSecret: document.getElementById('m-bootstrap-secret').value.trim() || undefined,
      });
      showToast('家庭组已创建！');
    } else if (action === 'submit-join') {
      const joinToken = document.getElementById('j-token').value.trim();
      const displayName = document.getElementById('j-display-name').value.trim() || '家庭成员';
      if (!joinToken) { showToast('请粘贴 fqg1: 开头的加入令牌', true); return; }
      await callAppTool('quota_app_join_family', { joinToken, displayName });
      showToast('已加入家庭组！');
    } else if (action === 'edit-member') {
      const id = btn.dataset.id;
      uiState.editingMemberId = uiState.editingMemberId === id ? null : id;
      render();
    } else if (action === 'save-member') {
      const id = btn.dataset.id;
      const displayName = document.getElementById(`em-name-${id}`).value.trim();
      const geminiWeeklyLimitPct = parseOptionalLimit(document.getElementById(`em-g-${id}`).value);
      const thirdPartyWeeklyLimitPct = parseOptionalLimit(document.getElementById(`em-t-${id}`).value);
      await callAppTool('quota_app_update_member', {
        memberId: id,
        displayName: displayName || undefined,
        geminiWeeklyLimitPct,
        thirdPartyWeeklyLimitPct,
      });
      uiState.editingMemberId = null;
      showToast('成员阈值已更新');
      render();
    } else if (action === 'toggle-pause') {
      const id = btn.dataset.id;
      const paused = btn.dataset.paused === '1';
      await callAppTool('quota_app_update_member', { memberId: id, paused: !paused });
      showToast(!paused ? '已暂停该成员' : '已恢复该成员');
    } else if (action === 'remove-member') {
      const key = `remove:${btn.dataset.id}`;
      if (uiState.confirmActionKey !== key) {
        uiState.confirmActionKey = key;
        render();
        return;
      }
      uiState.confirmActionKey = null;
      await callAppTool('quota_app_update_member', { memberId: btn.dataset.id, remove: true });
      showToast('成员已移除');
    } else if (action === 'create-invite') {
      const label = document.getElementById('inv-label').value.trim();
      const geminiWeeklyLimitPct = parseOptionalLimit(document.getElementById('inv-g').value);
      const thirdPartyWeeklyLimitPct = parseOptionalLimit(document.getElementById('inv-t').value);
      const expiresHours = Number(document.getElementById('inv-hours').value || 168);
      const maxUses = Number(document.getElementById('inv-uses').value || 1);
      await callAppTool('quota_app_create_invite', {
        label,
        geminiWeeklyLimitPct,
        thirdPartyWeeklyLimitPct,
        expiresHours,
        maxUses,
      });
      showToast('邀请令牌已生成');
    } else if (action === 'revoke-invite') {
      const code = btn.dataset.code;
      await callAppTool('quota_app_revoke_invite', { code });
      if (uiState.lastCreatedInvite?.code === code) {
        uiState.lastCreatedInvite = null;
      }
      showToast('邀请码已吊销');
      render();
    } else if (action === 'remove-invite') {
      const code = btn.dataset.code;
      await callAppTool('quota_app_remove_invite', { code });
      if (uiState.lastCreatedInvite?.code === code) {
        uiState.lastCreatedInvite = null;
      }
      showToast('已移除失效邀请令牌');
      render();
    } else if (action === 'clear-inactive-invites') {
      const key = 'clear-inactive-invites';
      if (uiState.confirmActionKey !== key) {
        uiState.confirmActionKey = key;
        render();
        return;
      }
      uiState.confirmActionKey = null;
      const res = await callAppTool('quota_app_clear_inactive_invites', {});
      const removedCodes = res?.lastInviteCleanup?.removedCodes || [];
      if (uiState.lastCreatedInvite && removedCodes.includes(uiState.lastCreatedInvite.code)) {
        uiState.lastCreatedInvite = null;
      }
      const count = res?.lastInviteCleanup?.removedCount ?? removedCodes.length;
      showToast(`已清理 ${count} 个失效邀请令牌`);
      render();
    } else if (action === 'save-policy') {
      await callAppTool('quota_app_update_policy', {
        familyName: document.getElementById('p-family-name').value.trim(),
        mode: document.getElementById('p-mode').value,
        offlinePolicy: {
          mode: document.getElementById('p-offline-mode').value,
          graceMinutes: Number(document.getElementById('p-grace-min').value || 0),
        },
        resetReleasePolicy: {
          noticeHoursBeforeReset: Number(document.getElementById('p-notice-hours').value || 0),
          freePoolHoursBeforeReset: Number(document.getElementById('p-freepool-hours').value || 0),
          freePoolEnabled: document.getElementById('p-freepool-enabled').checked,
          freePoolIncludeReserveFloor: true,
          freePoolAllowZeroCapMembers: document.getElementById('p-freepool-zerocap').checked,
        },
        allowMasterSelfBlock: document.getElementById('p-master-self-block').checked,
      });
      showToast('全局策略已保存');
    } else if (action === 'check-update') {
      const st = await callAppTool('quota_app_check_update', {});
      const meta = st?.updateMeta;
      if (meta?.hasUpdate) {
        showToast(`发现新版本 ${fmtVersion(meta.remoteVersion)}，点击「一键热更新」即可升级`);
      } else {
        showToast(`当前已是最新版本 ${fmtVersion(st?.pluginVersion || meta?.localVersion)}`);
      }
    } else if (action === 'apply-update') {
      const st = await callAppTool('quota_app_apply_update', { force: false });
      const res = st?.lastUpdateResult;
      showToast(res?.message || '热更新完成');
    } else if (action === 'apply-force-update') {
      const st = await callAppTool('quota_app_apply_update', { force: true });
      const res = st?.lastUpdateResult;
      showToast(res?.message || '强制热更新完成，正在解锁');
    } else if (action === 'toggle-contribute') {
      uiState.contribute.open = !uiState.contribute.open;
      render();
    } else if (action === 'contrib-target-type') {
      uiState.contribute.targetType = btn.dataset.type === 'member' ? 'member' : 'free_pool';
      render();
    } else if (action === 'contrib-pct') {
      const ratio = Number(btn.dataset.ratio || 0);
      const c = getContributeResolvedState(uiState.data);
      const val = Math.floor(c.maxCenti * ratio) / 100;
      uiState.contribute.amountInput = val > 0 ? val.toFixed(2).replace(/\.?0+$/, '') : '';
      render();
    } else if (action === 'submit-contribute') {
      const c = getContributeResolvedState(uiState.data);
      if (c.errorMsg) {
        showToast(c.errorMsg, true);
        return;
      }
      const payload = {
        bucket: c.bucket,
        targetType: c.targetType,
        amountPct: c.amountPct,
        note: String(uiState.contribute.note || '').trim() || undefined,
      };
      if (c.targetType === 'member' && c.targetPeer) {
        payload.targetMemberId = c.targetPeer.memberId;
      }
      const res = await callAppTool('quota_app_contribute_quota', payload);
      const last = res?.lastContribution;
      uiState.contribute.amountInput = '';
      uiState.contribute.note = '';
      showToast(
        last?.targetType === 'free_pool'
          ? `已向共享自由池贡献 ${Number(last.amountPct).toFixed(2).replace(/\.?0+$/, '')}%`
          : `已赠予「${last?.toDisplayName || ''}」${Number(last?.amountPct || c.amountPct).toFixed(2).replace(/\.?0+$/, '')}%`
      );
      render();
    } else if (action === 'up-fill-current') {
      uiState.pushUpdate.minVersion = uiState.data?.pluginVersion || '1.3.6';
      render();
    } else if (action === 'push-force-update') {
      const minRequiredVersion = document.getElementById('up-min-version')?.value.trim() || uiState.data?.pluginVersion || '1.3.6';
      const forceUpdate = Boolean(document.getElementById('up-force-toggle')?.checked);
      const updateMessage = document.getElementById('up-message')?.value.trim() || '';
      uiState.pushUpdate = { minVersion: minRequiredVersion, forceUpdate, message: updateMessage, initialized: true };
      const res = await callAppTool('quota_app_push_update', {
        minRequiredVersion,
        forceUpdate,
        updateMessage,
      });
      const up = res?.lastUpdatePush;
      showToast(up?.forceUpdate ? `已推送强制热更新 v${up.minRequiredVersion}` : '已更新推送策略');
    } else if (action === 'push-latest-remote') {
      const updateMessage = document.getElementById('up-message')?.value.trim() || '';
      const res = await callAppTool('quota_app_push_update', {
        forceUpdate: true,
        useLatestRemote: true,
        updateMessage,
      });
      const up = res?.lastUpdatePush;
      uiState.pushUpdate = {
        minVersion: up?.minRequiredVersion || uiState.pushUpdate.minVersion,
        forceUpdate: true,
        message: updateMessage,
        initialized: true,
      };
      showToast(`已按远端最新版推送强制热更新 v${up?.minRequiredVersion || ''}`);
    } else if (action === 'clear-force-update') {
      await callAppTool('quota_app_push_update', {
        minRequiredVersion: uiState.pushUpdate.minVersion || uiState.data?.pluginVersion || '1.3.6',
        forceUpdate: false,
        updateMessage: uiState.pushUpdate.message || '',
      });
      uiState.pushUpdate.forceUpdate = false;
      showToast('已关闭强制更新拦截');
    } else if (action === 'open-arbitrate') {
      const bucket = btn.dataset.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
      if (btn.dataset.toggle === '1' && uiState.arbitrate.open && uiState.arbitrate.bucket === bucket) {
        uiState.arbitrate.open = false;
      } else {
        openArbitratePanel(bucket, uiState.data);
      }
      render();
    } else if (action === 'close-arbitrate') {
      uiState.arbitrate.open = false;
      render();
    } else if (action === 'arb-fill-all') {
      const bucket = uiState.arbitrate.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
      const avail = Math.round(Number(uiState.data?.poolState?.[bucket]?.unattributedUsedPct || 0) * 100) / 100;
      uiState.arbitrate.amountInput = avail > 0 ? String(avail) : '';
      render();
    } else if (action === 'arb-preset') {
      const preset = btn.dataset.preset;
      const members = uiState.data?.members || [];
      if (preset === 'members') {
        uiState.arbitrate.selectedMemberIds = members.filter((m) => m.role !== 'master').map((m) => m.memberId);
      } else if (preset === 'active') {
        uiState.arbitrate.selectedMemberIds = members.filter((m) => !m.paused).map((m) => m.memberId);
      } else {
        uiState.arbitrate.selectedMemberIds = members.map((m) => m.memberId);
      }
      render();
    } else if (action === 'submit-arbitrate') {
      const arb = getArbitrateResolvedState(uiState.data);
      if (arb.errorMsg) {
        showToast(arb.errorMsg, true);
        return;
      }
      const res = await callAppTool('quota_app_arbitrate', {
        bucket: arb.bucket,
        amountPct: arb.distributedPct,
        memberIds: arb.selectedIds,
        note: String(uiState.arbitrate.note || '').trim() || undefined,
      });
      const last = res?.lastArbitration;
      const rem = Number(last?.remainingUnattributedPct ?? 0);
      if (rem > 0) {
        uiState.arbitrate.amountInput = String(rem);
      } else {
        uiState.arbitrate.open = false;
        uiState.arbitrate.note = '';
      }
      showToast(`已将 ${Number(last?.distributedPct || arb.distributedPct).toFixed(2)}% 平摊给 ${last?.memberCount || arb.selectedIds.length} 位成员${rem > 0 ? `，剩余未归因 ${rem.toFixed(2)}%` : ''}`);
      render();
    } else if (action === 'undo-rollover') {
      const bucket = btn.dataset.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
      const key = `undo-rollover:${bucket}`;
      if (uiState.confirmActionKey !== key) {
        uiState.confirmActionKey = key;
        render();
        return;
      }
      uiState.confirmActionKey = null;
      const res = await callAppTool('quota_app_undo_rollover', { bucket, rescaleToActual: true });
      const u = res?.lastRolloverUndo;
      showToast(`已撤销误重置并校准：成员合计 ${Number(u?.beforeMembersSum || 0).toFixed(2)}% → ${Number(u?.afterMembersSum || 0).toFixed(2)}%（真实已用 ${Number(u?.actualUsedPct || 0).toFixed(2)}%）`);
      render();
    } else if (action === 'disconnect') {
      if (uiState.confirmActionKey !== 'disconnect') {
        uiState.confirmActionKey = 'disconnect';
        render();
        return;
      }
      uiState.confirmActionKey = null;
      await callAppTool('quota_app_disconnect', {});
      showToast('已断开并清空本地配置');
    }
  } catch {
    // toast already shown
  }
});

// Preserve keyboard focus & slider drag during live input edits.
root.addEventListener('input', (ev) => {
  const el = ev.target;
  if (!el) return;
  if (el.id === 'arb-amount') {
    uiState.arbitrate.amountInput = el.value;
    syncArbitratePreview();
  } else if (el.id === 'arb-note') {
    uiState.arbitrate.note = el.value;
  } else if (el.id === 'contrib-range') {
    uiState.contribute.amountInput = Number(el.value) > 0 ? String(Math.round(Number(el.value) * 100) / 100) : '';
    syncContributePreview();
  } else if (el.id === 'contrib-amount') {
    uiState.contribute.amountInput = el.value;
    syncContributePreview();
  } else if (el.id === 'contrib-note') {
    uiState.contribute.note = el.value;
  } else if (el.id === 'up-min-version') {
    uiState.pushUpdate.minVersion = el.value;
  } else if (el.id === 'up-message') {
    uiState.pushUpdate.message = el.value;
  }
});

root.addEventListener('change', (ev) => {
  const el = ev.target;
  if (!el) return;
  if (el.id === 'arb-bucket') {
    const b = el.value === 'thirdParty' ? 'thirdParty' : 'gemini';
    const avail = Math.round(Number(uiState.data?.poolState?.[b]?.unattributedUsedPct || 0) * 100) / 100;
    uiState.arbitrate.bucket = b;
    uiState.arbitrate.amountInput = avail > 0 ? String(avail) : '';
    render();
  } else if (el.classList?.contains('fqg-arb-member-check')) {
    const checkedIds = Array.from(root.querySelectorAll('.fqg-arb-member-check:checked')).map((input) => input.value);
    uiState.arbitrate.selectedMemberIds = checkedIds;
    render();
  } else if (el.id === 'contrib-bucket') {
    uiState.contribute.bucket = el.value === 'thirdParty' ? 'thirdParty' : 'gemini';
    uiState.contribute.amountInput = '';
    render();
  } else if (el.id === 'contrib-target') {
    uiState.contribute.targetMemberId = el.value;
    render();
  } else if (el.id === 'up-force-toggle') {
    uiState.pushUpdate.forceUpdate = Boolean(el.checked);
  }
});

// Register handlers BEFORE connect() so no notification is missed.
app.ontoolinput = () => {
  if (!uiState.data) {
    root.innerHTML = '<div class="fqg-loading">正在读取家庭组额度...</div>';
  }
};

app.ontoolresult = async () => {
  await refreshState();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function pullCloudOnOpen() {
  if (!uiState.data?.configured || uiState.busy) return;
  try {
    const res = await app.callServerTool({ name: 'quota_app_pull_cloud', arguments: {} });
    if (!res?.isError && res?.structuredContent) {
      uiState.data = res.structuredContent;
      render();
    }
  } catch {
    // silent on startup; local cache remains displayed
  }
}

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshState();
  void pullCloudOnOpen();
}

init().catch((err) => {
  root.innerHTML = `<div class="fqg-banner danger">初始化界面失败：${esc(err?.message || String(err))}</div>`;
});
