import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
function readPluginVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    if (manifest?.version && typeof manifest.version === 'string') return manifest.version.trim();
  } catch {
    // fallback below
  }
  return '1.3.6';
}
export function getCurrentPluginVersion() {
  return readPluginVersion();
}
export const PLUGIN_VERSION = readPluginVersion();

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

export function resolveDataDir(argv = process.argv) {
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val && val !== '${PLUGIN_DATA}') return path.resolve(val);
    }
  }
  const envDir = process.env.FAMILY_QUOTA_DATA_DIR || process.env.PLUGIN_DATA;
  if (envDir && envDir !== '${PLUGIN_DATA}') {
    return path.resolve(envDir);
  }
  return path.join(os.homedir(), '.gemini', 'family-quota-guard-data');
}

export function getPaths(dataDir = resolveDataDir()) {
  return {
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    stateFile: path.join(dataDir, 'state.json'),
    outboxFile: path.join(dataDir, 'outbox.jsonl'),
    refreshLockFile: path.join(dataDir, 'refresh.lock'),
    logsDir: path.join(dataDir, 'logs'),
    hooksLogFile: path.join(dataDir, 'logs', 'hooks.log'),
  };
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, payload, 'utf8');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if (attempt === 3) {
        try {
          fs.writeFileSync(filePath, payload, 'utf8');
          fs.unlinkSync(tmpPath);
          return;
        } catch {
          try { fs.unlinkSync(tmpPath); } catch {}
          throw err;
        }
      }
      const end = Date.now() + 25 * (attempt + 1);
      while (Date.now() < end) {
        // brief synchronous backoff for Windows file lock races
      }
    }
  }
}

export function defaultConfig() {
  return {
    role: 'unconfigured', // 'unconfigured' | 'master' | 'member'
    workerUrl: '',
    familyId: '',
    memberId: '',
    displayName: '',
    token: '',
    configuredAt: null,
  };
}

export function defaultState() {
  return {
    lastSuccessfulSyncAt: null,
    lastSyncAttemptAt: null,
    lastSyncError: null,
    serverClockOffsetMs: 0,
    authRevoked: false,
    lastUsageSnapshotAt: null,
    usageSnapshot: null,
    cachedPolicy: null,
    cachedMemberState: null,
    cachedPoolState: null,
    cachedDecision: null,
    cachedMembers: null,
    cachedPeers: null,
    cachedContributions: null,
    cachedInvites: null,
    cachedAnomalies: null,
    cachedEvents: null,
    cachedHistory: null,
    localOfflinePending: {
      gemini: { costUnits: 0, tokens: 0 },
      thirdParty: { costUnits: 0, tokens: 0 },
    },
    transcriptCursors: {},
    debouncedNotices: {},
    lastInvocationContext: null,
    updateMeta: null,
  };
}

export function loadConfig(dataDir) {
  const { configFile } = getPaths(dataDir);
  return { ...defaultConfig(), ...readJsonSafe(configFile, {}) };
}

export function saveConfig(dataDir, config) {
  const { configFile } = getPaths(dataDir);
  writeJsonAtomic(configFile, config);
}

export function loadState(dataDir) {
  const { stateFile } = getPaths(dataDir);
  const raw = readJsonSafe(stateFile, {});
  const base = defaultState();
  return {
    ...base,
    ...raw,
    localOfflinePending: {
      gemini: { ...base.localOfflinePending.gemini, ...(raw?.localOfflinePending?.gemini || {}) },
      thirdParty: { ...base.localOfflinePending.thirdParty, ...(raw?.localOfflinePending?.thirdParty || {}) },
    },
    transcriptCursors: raw?.transcriptCursors && typeof raw.transcriptCursors === 'object' ? raw.transcriptCursors : {},
    debouncedNotices: raw?.debouncedNotices && typeof raw.debouncedNotices === 'object' ? raw.debouncedNotices : {},
  };
}

export function saveState(dataDir, state) {
  const { stateFile } = getPaths(dataDir);
  writeJsonAtomic(stateFile, state);
}

export function appendOutbox(dataDir, events) {
  if (!Array.isArray(events) || events.length === 0) return;
  const { outboxFile } = getPaths(dataDir);
  ensureDir(path.dirname(outboxFile));
  const lines = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.appendFileSync(outboxFile, lines, 'utf8');
}

export function readOutbox(dataDir, maxItems = 200) {
  const { outboxFile } = getPaths(dataDir);
  try {
    if (!fs.existsSync(outboxFile)) return [];
    const content = fs.readFileSync(outboxFile, 'utf8');
    const items = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed));
      } catch {
        // skip corrupted line
      }
      if (items.length >= maxItems) break;
    }
    return items;
  } catch {
    return [];
  }
}

export function pruneOutboxByTurnIds(dataDir, confirmedTurnIds) {
  if (!confirmedTurnIds || confirmedTurnIds.size === 0) return;
  const { outboxFile } = getPaths(dataDir);
  try {
    if (!fs.existsSync(outboxFile)) return;
    const content = fs.readFileSync(outboxFile, 'utf8');
    const remaining = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj.turnId && confirmedTurnIds.has(obj.turnId)) continue;
        remaining.push(JSON.stringify(obj));
      } catch {
        // drop invalid line
      }
    }
    const tmp = `${outboxFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, remaining.length > 0 ? remaining.join('\n') + '\n' : '', 'utf8');
    fs.renameSync(tmp, outboxFile);
  } catch {
    // non-fatal
  }
}

const MAX_HOOKS_LOG_BYTES = 256 * 1024;
const KEEP_HOOKS_LOG_BYTES = 64 * 1024;

export function appendHookLog(dataDir, message) {
  try {
    const { logsDir, hooksLogFile } = getPaths(dataDir);
    ensureDir(logsDir);
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFileSync(hooksLogFile, line, 'utf8');
    const st = fs.statSync(hooksLogFile);
    if (st.size > MAX_HOOKS_LOG_BYTES) {
      const buf = fs.readFileSync(hooksLogFile);
      const tail = buf.subarray(Math.max(0, buf.length - KEEP_HOOKS_LOG_BYTES));
      const nl = tail.indexOf(0x0a);
      const trimmed = nl >= 0 && nl < tail.length - 1 ? tail.subarray(nl + 1) : tail;
      fs.writeFileSync(hooksLogFile, trimmed);
    }
  } catch {
    // never throw from logging
  }
}

export function maskToken(token) {
  if (!token || typeof token !== 'string') return '';
  if (token.length <= 10) return '****';
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

export function normalizeWorkerUrl(url) {
  const s = String(url || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    throw new Error('Worker 地址必须以 https://（或本地测试 http://）开头。');
  }
  return s;
}

export function encodeJoinToken(payload) {
  const json = JSON.stringify({
    v: 1,
    workerUrl: normalizeWorkerUrl(payload.workerUrl),
    familyId: String(payload.familyId || '').trim(),
    inviteCode: String(payload.inviteCode || '').trim().toUpperCase(),
    familyName: payload.familyName || '',
    geminiWeeklyLimitPct: payload.geminiWeeklyLimitPct ?? null,
    thirdPartyWeeklyLimitPct: payload.thirdPartyWeeklyLimitPct ?? null,
  });
  return `fqg1:${Buffer.from(json, 'utf8').toString('base64url')}`;
}

export function decodeJoinToken(tokenStr) {
  const raw = String(tokenStr || '').trim();
  if (!raw.startsWith('fqg1:')) {
    throw new Error('无效的加入令牌，必须以 fqg1: 开头。');
  }
  let parsed;
  try {
    const json = Buffer.from(raw.slice(5), 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    throw new Error('加入令牌解析失败，请确认粘贴完整。');
  }
  if (!parsed?.workerUrl || !parsed?.familyId || !parsed?.inviteCode) {
    throw new Error('加入令牌缺少必要字段（workerUrl / familyId / inviteCode）。');
  }
  return {
    v: parsed.v || 1,
    workerUrl: normalizeWorkerUrl(parsed.workerUrl),
    familyId: String(parsed.familyId).trim(),
    inviteCode: String(parsed.inviteCode).trim().toUpperCase(),
    familyName: parsed.familyName || '',
    geminiWeeklyLimitPct: parsed.geminiWeeklyLimitPct ?? null,
    thirdPartyWeeklyLimitPct: parsed.thirdPartyWeeklyLimitPct ?? null,
  };
}

export function summarizeConfigForModel(config) {
  return {
    role: config.role,
    workerUrl: config.workerUrl,
    familyId: config.familyId,
    memberId: config.memberId,
    displayName: config.displayName,
    configuredAt: config.configuredAt,
    hasToken: Boolean(config.token),
    tokenMasked: maskToken(config.token),
  };
}
