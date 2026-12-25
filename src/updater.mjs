import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, loadState, normalizeWorkerUrl, PLUGIN_ROOT, saveState } from './config.mjs';

export const DEFAULT_REPO = 'TomSonny/FamilyGroup';
export const DEFAULT_BRANCH = 'main';
export const UPDATE_CHECK_INTERVAL_MS = 6 * 3600_000;

const RUNTIME_FILES = ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md'];
const RUNTIME_DIRS = ['assets', 'dist', 'hooks', 'rules', 'skills', 'src'];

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

export function readLocalVersion(pluginRoot = PLUGIN_ROOT) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
    if (manifest?.version && typeof manifest.version === 'string') {
      return manifest.version.trim();
    }
  } catch {
    // ignore
  }
  return '0.0.0';
}

export function parseRepoSlug(pluginRoot = PLUGIN_ROOT, overrideRepo = '') {
  const candidate = String(overrideRepo || '').trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate)) {
    return candidate;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
    const repoField = manifest?.repository;
    const url = typeof repoField === 'string' ? repoField : repoField?.url;
    if (typeof url === 'string') {
      const m = url.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/)?$/i);
      if (m) return m[1];
    }
  } catch {
    // fallback
  }
  return DEFAULT_REPO;
}

function readDepsJson(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return JSON.stringify(pkg.dependencies || {});
  } catch {
    return '{}';
  }
}

async function fetchRemoteManifest(repoSlug, branch, timeoutMs) {
  const rawUrl = `https://raw.githubusercontent.com/${repoSlug}/${encodeURIComponent(branch)}/plugin.json?t=${Date.now()}`;
  try {
    const res = await fetch(rawUrl, {
      headers: { 'cache-control': 'no-cache', 'user-agent': 'family-quota-guard-updater' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      return await res.json();
    }
  } catch {
    // try GitHub API fallback below
  }

  const apiUrl = `https://api.github.com/repos/${repoSlug}/contents/plugin.json?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(apiUrl, {
    headers: {
      accept: 'application/vnd.github.raw+json',
      'user-agent': 'family-quota-guard-updater',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(
        `无法获取远端版本信息（HTTP 404）：仓库 ${repoSlug} 可能为私有仓库。请将仓库设为 Public，或在 cloudflare-worker 目录执行 npx wrangler secret put GITHUB_TOKEN 配置只读 PAT 后重试。`
      );
    }
    throw new Error(`无法获取远端版本信息（HTTP ${res.status}）`);
  }
  return await res.json();
}

async function fetchLatestCommitInfo(repoSlug, branch) {
  try {
    const apiUrl = `https://api.github.com/repos/${repoSlug}/commits/${encodeURIComponent(branch)}`;
    const res = await fetch(apiUrl, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'family-quota-guard-updater',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      remoteSha: data?.sha ? String(data.sha).slice(0, 7) : null,
      commitMessage: data?.commit?.message ? String(data.commit.message).split(/\r?\n/)[0].slice(0, 120) : null,
      commitDate: data?.commit?.committer?.date || data?.commit?.author?.date || null,
    };
  } catch {
    return null;
  }
}

function getWorkerRelayInfo(dataDir) {
  if (!dataDir) return null;
  try {
    const cfg = loadConfig(dataDir);
    if (cfg && cfg.role !== 'unconfigured' && cfg.workerUrl && cfg.familyId && cfg.token) {
      return {
        workerUrl: normalizeWorkerUrl(cfg.workerUrl),
        familyId: String(cfg.familyId).trim(),
        token: String(cfg.token).trim(),
      };
    }
  } catch {
    // ignore
  }
  return null;
}

export async function checkForUpdate({
  pluginRoot = PLUGIN_ROOT,
  dataDir,
  repo,
  branch = DEFAULT_BRANCH,
  timeoutMs = 8000,
} = {}) {
  let repoSlug = parseRepoSlug(pluginRoot, repo);
  let repoUrl = `https://github.com/${repoSlug}`;
  const localVersion = readLocalVersion(pluginRoot);
  const checkedAt = new Date().toISOString();

  let remoteVersion = '';
  let remoteSha = null;
  let commitMessage = null;
  let commitDate = null;
  let source = 'github_direct';

  const relay = getWorkerRelayInfo(dataDir);
  if (relay && !repo) {
    try {
      const relayUrl = `${relay.workerUrl}/api/families/${encodeURIComponent(relay.familyId)}/updates/latest`;
      const res = await fetch(relayUrl, {
        headers: {
          authorization: `Bearer ${relay.token}`,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.remoteVersion) {
          remoteVersion = String(data.remoteVersion).trim();
          remoteSha = data.remoteSha || null;
          commitMessage = data.commitMessage || null;
          commitDate = data.commitDate || null;
          if (data.repoSlug) repoSlug = data.repoSlug;
          if (data.repoUrl) repoUrl = data.repoUrl;
          source = 'worker_proxy';
        }
      }
    } catch {
      // fall back to direct GitHub below
    }
  }

  if (!remoteVersion) {
    const [manifest, commitInfo] = await Promise.all([
      fetchRemoteManifest(repoSlug, branch, timeoutMs),
      fetchLatestCommitInfo(repoSlug, branch),
    ]);
    remoteVersion = String(manifest?.version || '').trim();
    remoteSha = commitInfo?.remoteSha || null;
    commitMessage = commitInfo?.commitMessage || null;
    commitDate = commitInfo?.commitDate || null;
  }

  if (!remoteVersion) {
    throw new Error('远端 plugin.json 缺少 version 字段');
  }

  const hasUpdate = compareSemver(remoteVersion, localVersion) > 0;
  const prevMeta = dataDir ? loadState(dataDir).updateMeta : null;
  const updateMeta = {
    checkedAt,
    localVersion,
    remoteVersion,
    remoteSha,
    commitMessage,
    commitDate,
    hasUpdate,
    source,
    repoSlug,
    repoUrl,
    branch,
    lastUpdatedAt: prevMeta?.lastUpdatedAt || null,
    lastUpdateError: null,
  };

  if (dataDir) {
    const state = loadState(dataDir);
    state.updateMeta = updateMeta;
    saveState(dataDir, state);
  }

  return updateMeta;
}

function syncDirOverlayAndPrune(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = new Set(fs.readdirSync(srcDir));
  for (const existing of fs.readdirSync(dstDir)) {
    if (!srcEntries.has(existing)) {
      fs.rmSync(path.join(dstDir, existing), { recursive: true, force: true });
    }
  }
  for (const name of srcEntries) {
    const s = path.join(srcDir, name);
    const d = path.join(dstDir, name);
    const st = fs.statSync(s);
    if (st.isDirectory()) {
      syncDirOverlayAndPrune(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function runProdNpmInstall(pluginRoot) {
  const npmCmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const npmArgs = process.platform === 'win32'
    ? ['/d', '/s', '/c', 'npm install --omit=dev --ignore-scripts --no-audit --no-fund']
    : ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  execFileSync(npmCmd, npmArgs, {
    cwd: pluginRoot,
    stdio: 'pipe',
    windowsHide: true,
    timeout: 120_000,
  });
}

function scheduleMcpReload() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  if (!addr) return false;
  const headers = { 'content-type': 'application/json' };
  if (process.env.ANTIGRAVITY_CSRF_TOKEN) {
    headers['x-codeium-csrf-token'] = process.env.ANTIGRAVITY_CSRF_TOKEN;
  }
  const timer = setTimeout(() => {
    fetch(`http://${addr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverName: 'family-quota-guard_quota' }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }, 800);
  if (typeof timer.unref === 'function') timer.unref();
  return true;
}

export async function applyHotUpdate({
  pluginRoot = PLUGIN_ROOT,
  dataDir,
  repo,
  branch = DEFAULT_BRANCH,
  force = false,
  triggerMcpReload = true,
} = {}) {
  const info = await checkForUpdate({ pluginRoot, dataDir, repo, branch });
  const previousVersion = info.localVersion;

  if (!force && !info.hasUpdate) {
    return {
      updated: false,
      alreadyLatest: true,
      ...info,
      message: `当前已是最新版本 v${previousVersion}，无需更新。`,
    };
  }

  let depsReinstalled = false;
  const isGitRepo = fs.existsSync(path.join(pluginRoot, '.git'));
  const oldDepsJson = readDepsJson(pluginRoot);

  try {
    if (isGitRepo) {
      const dirty = execFileSync('git', ['status', '--porcelain'], {
        cwd: pluginRoot,
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
      if (dirty && !force) {
        throw new Error('本地 Git 仓库有未提交修改，为防覆盖已取消更新；请先提交或使用 force=true。');
      }
      execFileSync('git', ['pull', '--ff-only', 'origin', branch], {
        cwd: pluginRoot,
        stdio: 'pipe',
        windowsHide: true,
        timeout: 60_000,
      });
      const newDepsJson = readDepsJson(pluginRoot);
      if (newDepsJson !== oldDepsJson) {
        runProdNpmInstall(pluginRoot);
        depsReinstalled = true;
      }
    } else {
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'fqg-update-'));
      try {
        const isWin = process.platform === 'win32';
        const format = isWin ? 'zip' : 'tarball';
        const directUrl = isWin
          ? `https://codeload.github.com/${info.repoSlug}/zip/refs/heads/${encodeURIComponent(branch)}`
          : `https://codeload.github.com/${info.repoSlug}/tar.gz/refs/heads/${encodeURIComponent(branch)}`;
        const archivePath = path.join(tmpBase, isWin ? 'update.zip' : 'update.tar.gz');
        const extractDir = path.join(tmpBase, 'extracted');
        fs.mkdirSync(extractDir, { recursive: true });

        const relay = getWorkerRelayInfo(dataDir);
        const candidates = [];
        if (relay && !repo && info.source === 'worker_proxy') {
          candidates.push({
            url: `${relay.workerUrl}/api/families/${encodeURIComponent(relay.familyId)}/updates/archive?format=${format}`,
            headers: { authorization: `Bearer ${relay.token}` },
          });
        }
        candidates.push({
          url: directUrl,
          headers: { 'user-agent': 'family-quota-guard-updater' },
        });
        if (relay && !repo && info.source !== 'worker_proxy') {
          candidates.push({
            url: `${relay.workerUrl}/api/families/${encodeURIComponent(relay.familyId)}/updates/archive?format=${format}`,
            headers: { authorization: `Bearer ${relay.token}` },
          });
        }

        let downloadedBuf = null;
        let lastErrMsg = '';
        for (const cand of candidates) {
          try {
            const res = await fetch(cand.url, {
              headers: cand.headers,
              signal: AbortSignal.timeout(45_000),
            });
            if (res.ok) {
              downloadedBuf = Buffer.from(await res.arrayBuffer());
              break;
            }
            lastErrMsg = `HTTP ${res.status}`;
          } catch (e) {
            lastErrMsg = e?.message || String(e);
          }
        }
        if (!downloadedBuf) {
          throw new Error(`下载更新包失败（${lastErrMsg || '未知错误'}）`);
        }
        fs.writeFileSync(archivePath, downloadedBuf);

        if (isWin) {
          execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
            ],
            { stdio: 'pipe', windowsHide: true, timeout: 60_000 }
          );
        } else {
          execFileSync('tar', ['-xzf', archivePath, '-C', extractDir], {
            stdio: 'pipe',
            timeout: 60_000,
          });
        }

        const topEntries = fs.readdirSync(extractDir).filter((n) => fs.statSync(path.join(extractDir, n)).isDirectory());
        if (topEntries.length !== 1) {
          throw new Error(`更新包结构异常（顶层目录数：${topEntries.length}）`);
        }
        const srcRoot = path.join(extractDir, topEntries[0]);

        // Validate staging integrity before touching installed pluginRoot
        for (const req of [
          'plugin.json',
          'hooks.json',
          'mcp_config.json',
          'dist/dashboard.html',
          'src/mcpServer.mjs',
          'hooks/hook-entry.mjs',
        ]) {
          if (!fs.existsSync(path.join(srcRoot, req))) {
            throw new Error(`更新包缺少关键文件：${req}`);
          }
        }
        const stagedManifest = JSON.parse(fs.readFileSync(path.join(srcRoot, 'plugin.json'), 'utf8'));
        if (stagedManifest.name !== 'family-quota-guard') {
          throw new Error(`更新包插件名不匹配：${stagedManifest.name}`);
        }

        const newDepsJson = readDepsJson(srcRoot);

        // Overlay runtime directories in-place (preserves node_modules, .git, and PLUGIN_DATA)
        for (const dir of RUNTIME_DIRS) {
          const s = path.join(srcRoot, dir);
          if (fs.existsSync(s)) {
            syncDirOverlayAndPrune(s, path.join(pluginRoot, dir));
          }
        }
        for (const file of RUNTIME_FILES) {
          const s = path.join(srcRoot, file);
          if (fs.existsSync(s)) {
            fs.copyFileSync(s, path.join(pluginRoot, file));
          }
        }

        // Write slim runtime-only package.json
        const stagedPkgPath = path.join(srcRoot, 'package.json');
        if (fs.existsSync(stagedPkgPath)) {
          const stagedPkg = JSON.parse(fs.readFileSync(stagedPkgPath, 'utf8'));
          const runtimePkg = {
            name: stagedPkg.name,
            version: stagedPkg.version,
            description: stagedPkg.description,
            type: stagedPkg.type,
            private: true,
            dependencies: stagedPkg.dependencies,
          };
          fs.writeFileSync(path.join(pluginRoot, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8');
        }

        if (newDepsJson !== oldDepsJson) {
          runProdNpmInstall(pluginRoot);
          depsReinstalled = true;
        }
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    }
  } catch (err) {
    if (dataDir) {
      const state = loadState(dataDir);
      state.updateMeta = {
        ...(state.updateMeta || info),
        lastUpdateError: err?.message || String(err),
      };
      saveState(dataDir, state);
    }
    throw err;
  }

  const newVersion = readLocalVersion(pluginRoot);
  const nowIso = new Date().toISOString();
  if (dataDir) {
    const state = loadState(dataDir);
    state.updateMeta = {
      ...info,
      localVersion: newVersion,
      remoteVersion: newVersion,
      hasUpdate: false,
      lastUpdatedAt: nowIso,
      lastUpdateError: null,
    };
    saveState(dataDir, state);
  }

  const mcpReloadScheduled = triggerMcpReload ? scheduleMcpReload() : false;
  return {
    updated: true,
    alreadyLatest: false,
    previousVersion,
    newVersion,
    remoteSha: info.remoteSha,
    commitMessage: info.commitMessage,
    depsReinstalled,
    mcpReloadScheduled,
    repoUrl: info.repoUrl,
    message: `已热更新至 v${newVersion}（原 v${previousVersion}）。Hooks 与新版面板已立即生效${mcpReloadScheduled ? '，MCP 服务将在 1 秒内自动重载' : ''}。`,
  };
}
