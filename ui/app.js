import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Family Quota Guard', version: '1.1.0' }, {});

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

function renderPoolCard(title, poolBucket, mode) {
  const b = poolBucket || {};
  const rem = typeof b.remainingPct === 'number' ? b.remainingPct : null;
  const used = typeof b.usedPct === 'number' ? b.usedPct : null;
  const floor = Number(b.reserveFloorPct ?? 0);
  const usedWidth = used !== null ? Math.min(100, Math.max(0, used)) : 0;
  const floorMarkerLeft = Math.min(100, Math.max(0, 100 - floor));
  const fiveH = typeof b.fiveHourRemainingPct === 'number' ? b.fiveHourRemainingPct : null;

  const fillCls = rem !== null && floor > 0 && rem <= floor ? 'danger' : (used !== null ? barClass(used) : '');

  return `
    <div class="fqg-card">
      <div class="fqg-card-head">
        <h3 class="fqg-card-title">${esc(title)}</h3>
        <span class="fqg-muted">${b.cycleResetTime ? `重置：${esc(fmtCountdown(b.cycleResetTime))}` : '等待采集快照'}</span>
      </div>
      <div class="fqg-split">
        <div>
          <span class="fqg-metric-big">${rem !== null ? fmtPct(rem) : '—'}</span>
          <span class="fqg-muted"> 剩余 / 已用 ${used !== null ? fmtPct(used) : '—'}</span>
        </div>
        ${fiveH !== null ? `<span class="fqg-badge info">5h 剩余 ${fmtPct(fiveH)}</span>` : ''}
      </div>
      <div class="fqg-bar-wrap" title="红色刻度为母号预留底线（已用达 ${floorMarkerLeft.toFixed(0)}% 时触发保护）">
        <div class="fqg-bar-fill ${fillCls}" style="width:${usedWidth}%"></div>
        ${mode === 'shared_pool' && floor > 0 ? `<div class="fqg-bar-marker" style="left:${floorMarkerLeft}%"></div>` : ''}
      </div>
      <div class="fqg-row-meta">
        <span>${mode === 'shared_pool' ? `母号预留底线：${fmtPct(floor)}` : '独立额度模式'}</span>
        <span>${b.unattributedUsedPct > 0 ? `无归因：${fmtPct(b.unattributedUsedPct)}` : `已校准 ${b.calibratedSamples || 0} 次`}</span>
      </div>
    </div>
  `;
}

function renderUpdateBanner(data) {
  const meta = data?.updateMeta;
  if (!meta?.hasUpdate) return '';
  const sha = meta.remoteSha ? ` · ${meta.remoteSha}` : '';
  const msg = meta.commitMessage ? `<div class="fqg-muted" style="margin-top:4px;">更新内容：${esc(meta.commitMessage)}</div>` : '';
  return `
    <div class="fqg-banner info">
      <div class="fqg-split">
        <strong>发现新版本 ${esc(fmtVersion(meta.remoteVersion))}（当前 ${esc(fmtVersion(data.pluginVersion || meta.localVersion))}${esc(sha)}）</strong>
        <button class="fqg-btn small primary" data-action="apply-update" ${uiState.busy ? 'disabled' : ''}>${uiState.busy ? '更新中...' : '一键热更新'}</button>
      </div>
      ${msg}
    </div>
  `;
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
        <span class="fqg-badge">${esc(fmtVersion(uiState.data?.pluginVersion || '1.1.0'))}</span>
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
              <option value="shared_pool">共享家庭周额度池（推荐）</option>
              <option value="individual">独立周额度模式</option>
            </select>
          </div>
          <div class="fqg-field">
            <label>Gemini 预留底线 (%)</label>
            <input id="m-floor-gemini" type="number" min="0" max="100" class="fqg-input" value="20" />
          </div>
          <div class="fqg-field">
            <label>Claude/GPT 预留底线 (%)</label>
            <input id="m-floor-3p" type="number" min="0" max="100" class="fqg-input" value="20" />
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
  const gLim = m.limits?.gemini;
  const tLim = m.limits?.thirdParty;
  const gRatio = typeof gLim === 'number' && gLim > 0 ? Math.min(100, (g.usedPct / gLim) * 100) : Math.min(100, g.usedPct || 0);
  const tRatio = typeof tLim === 'number' && tLim > 0 ? Math.min(100, (t.usedPct / tLim) * 100) : Math.min(100, t.usedPct || 0);
  const online = onlineStatus(m.lastSeenAt);
  const isEditing = uiState.editingMemberId === m.memberId;
  const removeKey = `remove:${m.memberId}`;
  const isConfirmRemove = uiState.confirmActionKey === removeKey;

  const gTokens = (g.tokens?.input || 0) + (g.tokens?.output || 0);
  const tTokens = (t.tokens?.input || 0) + (t.tokens?.output || 0);

  return `
    <div class="fqg-member-card">
      <div class="fqg-member-top">
        <div class="fqg-member-name">
          <span>${esc(m.displayName)}</span>
          ${m.role === 'master' ? '<span class="fqg-badge info">母号</span>' : '<span class="fqg-badge">成员</span>'}
          ${m.clientVersion ? `<span class="fqg-badge ${masterVersion && m.clientVersion !== masterVersion ? 'warn' : ''}" title="${masterVersion && m.clientVersion !== masterVersion ? '成员插件版本与母号不一致，建议升级最新成员包' : '插件版本'}">${esc(fmtVersion(m.clientVersion))}</span>` : ''}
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
          <button class="fqg-btn small" data-action="reset-member" data-id="${esc(m.memberId)}" ${uiState.busy ? 'disabled' : ''}>重置用量</button>
          ${m.role !== 'master' ? `
            <button class="fqg-btn small danger" data-action="remove-member" data-id="${esc(m.memberId)}" ${uiState.busy ? 'disabled' : ''}>
              ${isConfirmRemove ? '确认移除？' : '移除'}
            </button>
          ` : ''}
        </div>
      </div>

      <div class="fqg-member-bars">
        <div>
          <div class="fqg-row-meta">
            <span>Gemini 周用量：<strong>${fmtPct(g.usedPct || 0)}</strong> / ${fmtLimit(gLim)}</span>
            <span class="fqg-muted">${fmtTokens(gTokens)} tok</span>
          </div>
          <div class="fqg-bar-wrap">
            <div class="fqg-bar-fill ${g.blocked ? 'danger' : barClass(gRatio)}" style="width:${gLim === 0 ? 100 : gRatio}%"></div>
          </div>
        </div>
        <div>
          <div class="fqg-row-meta">
            <span>Claude/GPT 3P：<strong>${fmtPct(t.usedPct || 0)}</strong> / ${fmtLimit(tLim)}</span>
            <span class="fqg-muted">${fmtTokens(tTokens)} tok</span>
          </div>
          <div class="fqg-bar-wrap">
            <div class="fqg-bar-fill ${t.blocked ? 'danger' : barClass(tRatio)}" style="width:${tLim === 0 ? 100 : tRatio}%"></div>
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
            <label>Gemini 上限 % (留空不限)</label>
            <input id="em-g-${esc(m.memberId)}" type="number" min="0" max="100" step="0.5" class="fqg-input" value="${gLim ?? ''}" placeholder="不限" />
          </div>
          <div class="fqg-field" style="width:140px;">
            <label>Claude/GPT 上限 % (0=禁止)</label>
            <input id="em-t-${esc(m.memberId)}" type="number" min="0" max="100" step="0.5" class="fqg-input" value="${tLim ?? ''}" placeholder="不限" />
          </div>
          <button class="fqg-btn primary small" data-action="save-member" data-id="${esc(m.memberId)}" ${uiState.busy ? 'disabled' : ''}>保存</button>
        </div>
      ` : ''}
    </div>
  `;
}

function renderMasterInvites(data) {
  const invites = data.invites || [];
  const latest = uiState.lastCreatedInvite;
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
      <h3 class="fqg-card-title" style="margin-bottom:8px;">邀请列表 (${invites.length})</h3>
      ${invites.length === 0 ? '<div class="fqg-empty">暂无邀请记录</div>' : `
        <div class="fqg-list">
          ${invites.map((inv) => `
            <div class="fqg-list-item">
              <div class="fqg-split">
                <div>
                  <strong>${esc(inv.code)}</strong> ${inv.label ? `<span class="fqg-muted">· ${esc(inv.label)}</span>` : ''}
                  <span class="fqg-badge ${inv.active ? 'ok' : 'warn'}" style="margin-left:6px;">${inv.revoked ? '已吊销' : (inv.active ? '有效' : '已用尽/过期')}</span>
                </div>
                <div class="fqg-actions">
                  ${inv.active ? `<button class="fqg-btn small" data-action="copy-text" data-text="${esc(inv.joinToken)}" data-label="已复制加入令牌">复制令牌</button>` : ''}
                  ${inv.active ? `<button class="fqg-btn small danger" data-action="revoke-invite" data-code="${esc(inv.code)}">吊销</button>` : ''}
                </div>
              </div>
              <div class="fqg-muted" style="margin-top:4px;">
                Gemini: ${fmtLimit(inv.geminiWeeklyLimitPct)} · 3P: ${fmtLimit(inv.thirdPartyWeeklyLimitPct)} · 已用 ${inv.usedCount}/${inv.maxUses} · 过期：${fmtTime(inv.expiresAt)}
              </div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;
}

function renderMasterPolicy(data) {
  const p = data.policy || {};
  const floor = p.reserveFloorPct || { gemini: 20, thirdParty: 20 };
  const off = p.offlinePolicy || { mode: 'grace_strict', graceMinutes: 10 };
  const events = data.events || [];
  const anomalies = data.anomalies || [];
  const history = data.history || [];

  return `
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
            <option value="shared_pool" ${p.mode === 'shared_pool' ? 'selected' : ''}>共享家庭周额度池</option>
            <option value="individual" ${p.mode === 'individual' ? 'selected' : ''}>独立周额度模式</option>
          </select>
        </div>
        <div class="fqg-field">
          <label>Gemini 预留底线 (%)</label>
          <input id="p-floor-g" type="number" min="0" max="100" class="fqg-input" value="${floor.gemini ?? 20}" />
        </div>
        <div class="fqg-field">
          <label>Claude/GPT 预留底线 (%)</label>
          <input id="p-floor-t" type="number" min="0" max="100" class="fqg-input" value="${floor.thirdParty ?? 20}" />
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
      </div>
      <label style="display:flex;align-items:center;gap:6px;margin-bottom:10px;font-size:12px;color:var(--fg-2);cursor:pointer;">
        <input id="p-master-self-block" type="checkbox" ${p.allowMasterSelfBlock ? 'checked' : ''} />
        允许母号也受自身设置的成员阈值限制（预留底线仍只拦子成员）
      </label>
      <button class="fqg-btn primary" data-action="save-policy" ${uiState.busy ? 'disabled' : ''}>保存全局策略</button>
    </div>

    ${anomalies.length > 0 ? `
      <div class="fqg-card" style="margin-bottom:12px;">
        <h3 class="fqg-card-title" style="margin-bottom:8px;">异常告警 (${anomalies.length})</h3>
        <div class="fqg-list">
          ${anomalies.slice(0, 10).map((a) => `
            <div class="fqg-list-item" style="border-color:var(--bd-warning);">
              <div>${esc(a.message)}</div>
              <div class="fqg-muted">${esc(fmtTime(a.timestamp))} · 检测端：${esc(a.detectedBy || '系统')}</div>
            </div>
          `).join('')}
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
          ${history.slice(0, 6).map((h) => `
            <div class="fqg-list-item">
              <div class="fqg-split">
                <strong>${h.bucket === 'thirdParty' ? 'Claude/GPT 3P' : 'Gemini'} 周期结束</strong>
                <span class="fqg-muted">${esc(fmtTime(h.endedAt))}</span>
              </div>
              <div class="fqg-muted">
                无归因：${fmtPct(h.unattributedUsedPct || 0)} · 成员归档：${(h.members || []).map((x) => `${esc(x.displayName)} ${fmtPct(x.attributedUsedPct)}`).join(' / ')}
              </div>
            </div>
          `).join('')}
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
  const recentAnom = anomalies[0];
  const offlineAlertMembers = members.filter((m) => m.role !== 'master' && m.lastSeenAt && (Date.now() - Date.parse(m.lastSeenAt)) > 15 * 60000);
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
        <span class="fqg-badge">${esc(fmtVersion(data.pluginVersion || '1.1.0'))}</span>
        <button class="fqg-btn small" data-action="check-update" ${uiState.busy ? 'disabled' : ''}>检查更新</button>
        <span class="fqg-badge info">母号管理</span>
        <span class="fqg-badge">${p.mode === 'individual' ? '独立额度' : '共享周额度池'}</span>
        <button class="fqg-btn small primary" data-action="sync-now" ${uiState.busy ? 'disabled' : ''}>${uiState.busy ? '同步中...' : '立即同步'}</button>
        <button class="fqg-btn small danger" data-action="disconnect" ${uiState.busy ? 'disabled' : ''}>${uiState.confirmActionKey === disconnectKey ? '确认断开？' : '断开'}</button>
      </div>
    </div>

    ${renderUpdateBanner(data)}
    ${uiState.error ? `<div class="fqg-banner danger">${esc(uiState.error)}</div>` : ''}
    ${data.syncMeta?.lastSyncError ? `<div class="fqg-banner">同步警告：${esc(data.syncMeta.lastSyncError)}</div>` : ''}
    ${recentAnom ? `<div class="fqg-banner">⚠️ 最新异常：${esc(recentAnom.message)}</div>` : ''}
    ${offlineAlertMembers.length > 0 ? `<div class="fqg-banner">有 ${offlineAlertMembers.length} 位成员超过 15 分钟未上报心跳：${offlineAlertMembers.map((m) => esc(m.displayName)).join('、')}</div>` : ''}

    <div class="fqg-grid">
      ${renderPoolCard('Gemini 周额度池', pool.gemini, p.mode)}
      ${renderPoolCard('Claude / GPT 3P 周额度池', pool.thirdParty, p.mode)}
    </div>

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
  const g = self.usage?.gemini || {};
  const t = self.usage?.thirdParty || {};
  const gLim = self.limits?.gemini;
  const tLim = self.limits?.thirdParty;
  const gRatio = typeof gLim === 'number' && gLim > 0 ? Math.min(100, (g.usedPct / gLim) * 100) : Math.min(100, g.usedPct || 0);
  const tRatio = typeof tLim === 'number' && tLim > 0 ? Math.min(100, (t.usedPct / tLim) * 100) : Math.min(100, t.usedPct || 0);

  let statusBadge = '<span class="fqg-badge ok">正常使用</span>';
  if (!decision.allowed) statusBadge = '<span class="fqg-badge danger">已超额拦截</span>';
  else if (self.paused) statusBadge = '<span class="fqg-badge danger">已暂停</span>';
  else if (decision.inOfflineGrace) statusBadge = `<span class="fqg-badge warn">离线宽限中 (${decision.graceRemainingMinutes ?? 0}分钟)</span>`;

  const disconnectKey = 'disconnect';

  return `
    <div class="fqg-header">
      <div class="fqg-brand">
        <div class="fqg-logo">FQ</div>
        <div>
          <h1 class="fqg-title">${esc(p.familyName || '家庭组额度')} · ${esc(self.displayName || data.config?.displayName || '成员')}</h1>
          <p class="fqg-subtitle">上次同步: ${esc(fmtTime(data.syncMeta?.lastSuccessfulSyncAt))} · 待上传队列: ${data.syncMeta?.outboxCount || 0}</p>
        </div>
      </div>
      <div class="fqg-actions">
        <span class="fqg-badge">${esc(fmtVersion(data.pluginVersion || '1.1.0'))}</span>
        <button class="fqg-btn small" data-action="check-update" ${uiState.busy ? 'disabled' : ''}>检查更新</button>
        ${statusBadge}
        <button class="fqg-btn small primary" data-action="sync-now" ${uiState.busy ? 'disabled' : ''}>${uiState.busy ? '同步中...' : '立即同步'}</button>
        <button class="fqg-btn small danger" data-action="disconnect" ${uiState.busy ? 'disabled' : ''}>${uiState.confirmActionKey === disconnectKey ? '确认退出？' : '退出'}</button>
      </div>
    </div>

    ${renderUpdateBanner(data)}
    ${uiState.error ? `<div class="fqg-banner danger">${esc(uiState.error)}</div>` : ''}
    ${!decision.allowed ? `<div class="fqg-banner danger">${esc(decision.reason)}</div>` : ''}
    ${decision.inOfflineGrace ? `<div class="fqg-banner">当前无法连接同步服务，已进入离线宽限模式（约剩余 ${decision.graceRemainingMinutes ?? 0} 分钟）。</div>` : ''}

    <div class="fqg-grid">
      <div class="fqg-card">
        <div class="fqg-card-head">
          <h3 class="fqg-card-title">我的 Gemini 周额度</h3>
          <span class="fqg-muted">上限：${fmtLimit(gLim)}</span>
        </div>
        <div class="fqg-metric-big">${fmtPct(g.usedPct || 0)}</div>
        <div class="fqg-bar-wrap">
          <div class="fqg-bar-fill ${g.blocked ? 'danger' : barClass(gRatio)}" style="width:${gLim === 0 ? 100 : gRatio}%"></div>
        </div>
        <div class="fqg-row-meta">
          <span>重置：${esc(fmtCountdown(pool.gemini?.cycleResetTime))}</span>
          <span>共享池剩余：${fmtPct(pool.gemini?.remainingPct)}（底线 ${fmtPct(pool.gemini?.reserveFloorPct)}）</span>
        </div>
        <div class="fqg-muted" style="margin-top:4px;">本周 Token：${fmtTokens((g.tokens?.input || 0) + (g.tokens?.output || 0))} · 对话轮次：${g.tokens?.turns || 0}</div>
      </div>

      <div class="fqg-card">
        <div class="fqg-card-head">
          <h3 class="fqg-card-title">我的 Claude / GPT 3P 周额度</h3>
          <span class="fqg-muted">上限：${fmtLimit(tLim)}</span>
        </div>
        <div class="fqg-metric-big">${fmtPct(t.usedPct || 0)}</div>
        <div class="fqg-bar-wrap">
          <div class="fqg-bar-fill ${t.blocked ? 'danger' : barClass(tRatio)}" style="width:${tLim === 0 ? 100 : tRatio}%"></div>
        </div>
        <div class="fqg-row-meta">
          <span>重置：${esc(fmtCountdown(pool.thirdParty?.cycleResetTime))}</span>
          <span>共享池剩余：${fmtPct(pool.thirdParty?.remainingPct)}（底线 ${fmtPct(pool.thirdParty?.reserveFloorPct)}）</span>
        </div>
        <div class="fqg-muted" style="margin-top:4px;">本周 Token：${fmtTokens((t.tokens?.input || 0) + (t.tokens?.output || 0))} · 对话轮次：${t.tokens?.turns || 0}</div>
      </div>
    </div>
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
      await callAppTool('quota_app_sync_now', { collectUsage: true });
      showToast('同步完成');
    } else if (action === 'submit-master') {
      const workerUrl = document.getElementById('m-worker-url').value.trim();
      if (!workerUrl) { showToast('请填写 Cloudflare Worker 地址', true); return; }
      await callAppTool('quota_app_setup_master', {
        workerUrl,
        familyName: document.getElementById('m-family-name').value.trim() || '我的家庭组',
        displayName: document.getElementById('m-display-name').value.trim() || '母号管理员',
        mode: document.getElementById('m-mode').value,
        geminiReserveFloorPct: Number(document.getElementById('m-floor-gemini').value || 20),
        thirdPartyReserveFloorPct: Number(document.getElementById('m-floor-3p').value || 20),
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
    } else if (action === 'reset-member') {
      await callAppTool('quota_app_update_member', { memberId: btn.dataset.id, resetUsage: true });
      showToast('已重置该成员周用量');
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
      await callAppTool('quota_app_revoke_invite', { code: btn.dataset.code });
      showToast('邀请码已吊销');
    } else if (action === 'save-policy') {
      await callAppTool('quota_app_update_policy', {
        familyName: document.getElementById('p-family-name').value.trim(),
        mode: document.getElementById('p-mode').value,
        reserveFloorPct: {
          gemini: Number(document.getElementById('p-floor-g').value || 0),
          thirdParty: Number(document.getElementById('p-floor-t').value || 0),
        },
        offlinePolicy: {
          mode: document.getElementById('p-offline-mode').value,
          graceMinutes: Number(document.getElementById('p-grace-min').value || 0),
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

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshState();
}

init().catch((err) => {
  root.innerHTML = `<div class="fqg-banner danger">初始化界面失败：${esc(err?.message || String(err))}</div>`;
});
