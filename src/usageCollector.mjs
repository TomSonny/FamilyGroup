import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPaths, PLUGIN_ROOT } from './config.mjs';

export function findAgyBinary() {
  const envOverride = process.env.AGY_BIN;
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride;
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const candidate = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(candidate)) return candidate;
    const altCandidate = path.join(os.homedir(), '.local', 'bin', 'agy.exe');
    if (fs.existsSync(altCandidate)) return altCandidate;
    return 'agy.exe';
  }
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/opt/homebrew/bin/agy',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'agy';
}

export function parseAgyUsageJson(rawObj, capturedAt = new Date().toISOString()) {
  const groups = rawObj?.command?.data?.groups || rawObj?.groups;
  if (!Array.isArray(groups)) {
    throw new Error('agy usage JSON 缺少 groups 字段。');
  }

  const snapshot = {
    capturedAt,
    gemini: {
      weeklyRemainingFraction: null,
      weeklyResetTime: null,
      fiveHourRemainingFraction: null,
      fiveHourResetTime: null,
    },
    thirdParty: {
      weeklyRemainingFraction: null,
      weeklyResetTime: null,
      fiveHourRemainingFraction: null,
      fiveHourResetTime: null,
    },
    rawDescription: rawObj?.command?.data?.description || '',
  };

  for (const g of groups) {
    for (const bucket of g.buckets || []) {
      const id = String(bucket.id || '').toLowerCase();
      const rem = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
        ? Math.max(0, Math.min(1, bucket.remaining_fraction))
        : (bucket.remaining_fraction === undefined && typeof bucket.reset_time === 'string' && bucket.reset_time.trim() !== ''
            ? 0
            : null);
      const reset = bucket.reset_time || null;

      if (id === 'gemini-weekly') {
        snapshot.gemini.weeklyRemainingFraction = rem;
        snapshot.gemini.weeklyResetTime = reset;
      } else if (id === 'gemini-5h') {
        snapshot.gemini.fiveHourRemainingFraction = rem;
        snapshot.gemini.fiveHourResetTime = reset;
      } else if (id === '3p-weekly') {
        snapshot.thirdParty.weeklyRemainingFraction = rem;
        snapshot.thirdParty.weeklyResetTime = reset;
      } else if (id === '3p-5h') {
        snapshot.thirdParty.fiveHourRemainingFraction = rem;
        snapshot.thirdParty.fiveHourResetTime = reset;
      }
    }
  }

  return snapshot;
}

export function collectAgyUsage({ timeoutMs = 25000 } = {}) {
  const agyBin = findAgyBinary();
  const startedAt = new Date().toISOString();
  return new Promise((resolve, reject) => {
    execFile(
      agyBin,
      ['usage', '--json'],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const outErr = new Error(`执行 agy usage --json 失败: ${err.message}${stderr ? ` (${stderr.trim()})` : ''}`);
          if (err?.code === 'ENOENT') {
            outErr.code = 'AGY_CLI_NOT_FOUND';
          }
          reject(outErr);
          return;
        }
        try {
          const text = String(stdout || '').trim();
          const jsonStart = text.indexOf('{');
          const parsed = JSON.parse(jsonStart >= 0 ? text.slice(jsonStart) : text);
          resolve(parseAgyUsageJson(parsed, startedAt));
        } catch (parseErr) {
          reject(new Error(`解析 agy usage --json 输出失败: ${parseErr.message}`));
        }
      }
    );
  });
}

export function triggerBackgroundRefresh(dataDir, { minIntervalMs = 20000 } = {}) {
  try {
    const { refreshLockFile } = getPaths(dataDir);
    const now = Date.now();
    if (fs.existsSync(refreshLockFile)) {
      const raw = fs.readFileSync(refreshLockFile, 'utf8').trim();
      const lastTs = Number(raw);
      if (Number.isFinite(lastTs) && now - lastTs < minIntervalMs) {
        return false;
      }
    }
    fs.mkdirSync(path.dirname(refreshLockFile), { recursive: true });
    fs.writeFileSync(refreshLockFile, String(now), 'utf8');

    const workerScript = path.join(PLUGIN_ROOT, 'hooks', 'refresh-worker.mjs');
    const child = spawn(
      process.execPath,
      [workerScript, `--data-dir=${dataDir}`],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, PLUGIN_DATA: dataDir },
      }
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}
