import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FamilyGroupController } from '../cloudflare-worker/src/core.js';
import {
  computeBucketResetWindow as computeWorkerResetWindow,
  createInitialFamilyState,
  createEmptyBucketStats,
  reconcileBucketSnapshot,
} from '../cloudflare-worker/src/attribution.js';
import { QuotaManager } from '../src/manager.mjs';
import { collectAgyUsage, parseAgyUsageJson } from '../src/usageCollector.mjs';
import { encodeJoinToken, decodeJoinToken, readOutbox } from '../src/config.mjs';
import {
  hostMatchesBypass,
  parseWindowsProxyServer,
  proxyFetch,
  resolveProxyForUrl,
} from '../src/httpTransport.mjs';
import {
  collectResetNotices,
  computeBucketResetWindow as computeLocalResetWindow,
  evaluateLocalDecision,
} from '../src/policyEngine.mjs';
import { extractNewTranscriptEvents } from '../src/transcriptParser.mjs';
import { applyHotUpdate, checkForUpdate, compareSemver } from '../src/updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function logPass(name) {
  console.log(`PASS: ${name}`);
}

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    const val = this.map.get(key);
    return val === undefined ? undefined : structuredClone(val);
  }
  async put(key, val) {
    this.map.set(key, structuredClone(val));
  }
}

function startMockWorkerServer() {
  const storage = new MemoryStorage();
  const controller = new FamilyGroupController(storage, {});

  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);
      const url = `http://127.0.0.1:${server.address().port}${req.url}`;
      const fetchReq = new Request(url, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' || rawBody.length === 0 ? undefined : rawBody,
      });
      const fetchRes = await controller.fetch(fetchReq);
      res.statusCode = fetchRes.status;
      fetchRes.headers.forEach((v, k) => res.setHeader(k, v));
      const text = await fetchRes.text();
      res.end(text);
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        storage,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function api(baseUrl, pathname, { method = 'GET', token = '', body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

function runHook(eventName, payload, dataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'hooks', 'hook-entry.mjs'), eventName], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, PLUGIN_DATA: dataDir, PLUGIN_ROOT },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      assert.equal(code, 0, `Hook ${eventName} exited with ${code}: ${stderr}`);
      let parsed;
      try {
        parsed = JSON.parse(stdout.trim());
      } catch (e) {
        throw new Error(`Hook ${eventName} produced invalid JSON stdout: ${stdout}`);
      }
      resolve({ parsed, stderr });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function assertStrictPreInvocationSchema(obj) {
  const allowedTop = new Set(['injectSteps', 'terminationBehavior']);
  for (const key of Object.keys(obj)) {
    assert.ok(allowedTop.has(key), `Unexpected top-level key in PreInvocation output: ${key}`);
  }
  if (obj.injectSteps) {
    assert.ok(Array.isArray(obj.injectSteps), 'injectSteps must be array');
    for (const s of obj.injectSteps) {
      const keys = Object.keys(s);
      for (const k of keys) {
        assert.ok(['systemMessage', 'userMessage', 'errorMessage'].includes(k), `Invalid injectStep key: ${k}`);
      }
    }
  }
}

async function runMcpSmokeTest(dataDir) {
  const child = spawn(
    process.execPath,
    [path.join(PLUGIN_ROOT, 'src', 'mcpServer.mjs'), `--data-dir=${dataDir}`],
    {
      cwd: PLUGIN_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );

  let buffer = '';
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout for ${method}. stderr=${stderr}`));
      }, 10000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  try {
    const initRes = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'verify-client', version: '1.0.0' },
    });
    assert.ok(initRes.serverInfo?.name === 'family-quota-guard', 'unexpected MCP server name');
    notify('notifications/initialized', {});

    const toolsRes = await request('tools/list', {});
    const toolNames = toolsRes.tools.map((t) => t.name);
    assert.ok(toolNames.includes('quota_open_dashboard'), 'missing quota_open_dashboard');
    assert.ok(toolNames.includes('quota_status'), 'missing quota_status');
    assert.ok(toolNames.includes('quota_arbitrate_unattributed'), 'missing quota_arbitrate_unattributed');
    assert.ok(toolNames.includes('quota_contribute_quota'), 'missing quota_contribute_quota');
    assert.ok(toolNames.includes('quota_push_update'), 'missing quota_push_update');
    assert.ok(toolNames.includes('quota_check_update'), 'missing quota_check_update');
    assert.ok(toolNames.includes('quota_hot_update'), 'missing quota_hot_update');
    assert.ok(toolNames.includes('quota_app_get_state'), 'missing quota_app_get_state');
    assert.ok(toolNames.includes('quota_app_arbitrate'), 'missing quota_app_arbitrate');
    assert.ok(toolNames.includes('quota_app_contribute_quota'), 'missing quota_app_contribute_quota');
    assert.ok(toolNames.includes('quota_app_push_update'), 'missing quota_app_push_update');
    assert.ok(toolNames.includes('quota_app_check_update'), 'missing quota_app_check_update');
    assert.ok(toolNames.includes('quota_app_apply_update'), 'missing quota_app_apply_update');
    assert.ok(toolNames.includes('quota_remove_invalid_invites'), 'missing quota_remove_invalid_invites');
    assert.ok(toolNames.includes('quota_app_remove_invite'), 'missing quota_app_remove_invite');
    assert.ok(toolNames.includes('quota_app_clear_inactive_invites'), 'missing quota_app_clear_inactive_invites');
    assert.ok(toolNames.includes('quota_app_pull_cloud'), 'missing quota_app_pull_cloud');
    const manageTool = toolsRes.tools.find((t) => t.name === 'quota_manage_member');
    assert.equal(manageTool.inputSchema?.properties?.resetUsage, undefined, 'quota_manage_member must not expose resetUsage');
    assert.equal(manageTool.inputSchema?.properties?.resetBucket, undefined, 'quota_manage_member must not expose resetBucket');
    const appUpdateMemberTool = toolsRes.tools.find((t) => t.name === 'quota_app_update_member');
    assert.equal(appUpdateMemberTool.inputSchema?.properties?.resetUsage, undefined, 'quota_app_update_member must not expose resetUsage');
    assert.equal(appUpdateMemberTool.inputSchema?.properties?.resetBucket, undefined, 'quota_app_update_member must not expose resetBucket');
    const dashTool = toolsRes.tools.find((t) => t.name === 'quota_open_dashboard');
    assert.equal(dashTool._meta?.ui?.resourceUri, 'ui://family-quota/dashboard.html');
    assert.ok(Array.isArray(dashTool._meta?.['com.google.antigravity/ui']?.entrypoints));

    const resList = await request('resources/list', {});
    assert.ok(resList.resources.some((r) => r.uri === 'ui://family-quota/dashboard.html'));

    const resRead = await request('resources/read', { uri: 'ui://family-quota/dashboard.html' });
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(resRead.contents[0].text.includes('Family Quota Guard'));

    const statusCall = await request('tools/call', { name: 'quota_status', arguments: {} });
    const statusJson = JSON.parse(statusCall.content[0].text);
    assert.equal(statusJson.configured, false);

    const openCall = await request('tools/call', { name: 'quota_open_dashboard', arguments: {} });
    assert.ok(openCall.structuredContent);

    logPass('6. MCP server stdio initialize, tools/list, resources/read, tools/call');
  } finally {
    child.kill();
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fqg-verify-'));
  try {
    // 1. UI Build check
    const distPath = path.join(PLUGIN_ROOT, 'dist', 'dashboard.html');
    assert.ok(fs.existsSync(distPath), 'dist/dashboard.html missing; run npm run build:ui');
    const html = fs.readFileSync(distPath, 'utf8');
    const sizeBytes = Buffer.byteLength(html, 'utf8');
    assert.ok(sizeBytes > 5000 && sizeBytes < 500 * 1024, `Unexpected dist/dashboard.html size: ${sizeBytes}`);
    assert.ok(!html.includes('/*__INLINE_CSS__*/'), 'Unreplaced CSS placeholder');
    assert.ok(!html.includes('/*__INLINE_JS__*/'), 'Unreplaced JS placeholder');
    assert.ok(html.includes('quota_app_arbitrate'), 'dist/dashboard.html missing quota_app_arbitrate');
    assert.ok(html.includes('open-arbitrate'), 'dist/dashboard.html missing open-arbitrate action');
    assert.ok(
      html.includes('仲裁平摊') || html.includes('\\u4EF2\\u88C1\\u5E73\\u644A'),
      'dist/dashboard.html missing arbitration button label'
    );
    assert.ok(html.includes('p-freepool-enabled'), 'dist/dashboard.html missing p-freepool-enabled');
    assert.ok(html.includes('p-notice-hours'), 'dist/dashboard.html missing p-notice-hours');
    assert.ok(html.includes('quota_app_contribute_quota'), 'dist/dashboard.html missing quota_app_contribute_quota');
    assert.ok(html.includes('quota_app_push_update'), 'dist/dashboard.html missing quota_app_push_update');
    assert.ok(html.includes('contrib-range'), 'dist/dashboard.html missing contrib-range');
    assert.ok(html.includes('push-force-update'), 'dist/dashboard.html missing push-force-update');
    assert.ok(html.includes('quota_app_remove_invite'), 'dist/dashboard.html missing quota_app_remove_invite');
    assert.ok(html.includes('quota_app_clear_inactive_invites'), 'dist/dashboard.html missing quota_app_clear_inactive_invites');
    assert.ok(html.includes('clear-inactive-invites'), 'dist/dashboard.html missing clear-inactive-invites');
    assert.ok(html.includes('remove-invite'), 'dist/dashboard.html missing remove-invite');
    assert.ok(html.includes('clear-revoked-token'), 'dist/dashboard.html missing clear-revoked-token');
    assert.ok(html.includes('quota_app_pull_cloud'), 'dist/dashboard.html missing quota_app_pull_cloud');
    assert.ok(!html.includes('reset-member'), 'dist/dashboard.html must not contain reset-member button');
    assert.ok(!html.includes('重置用量'), 'dist/dashboard.html must not contain 重置用量 label');
    assert.ok(!html.includes('m-floor-gemini'), 'dist/dashboard.html should not contain m-floor-gemini');
    assert.ok(!html.includes('p-floor-g'), 'dist/dashboard.html should not contain p-floor-g');
    assert.ok(!html.includes('p-freepool-floor'), 'dist/dashboard.html should not contain p-freepool-floor');
    assert.ok(html.includes('100%'), 'dist/dashboard.html missing 100% real quota label');
    assert.ok(
      /共享自由额度池|\\u5171\\u4eab\\u81ea\\u7531\\u989d\\u5ea6\\u6c60/i.test(html),
      'dist/dashboard.html missing Shared Free Quota Pool label'
    );
    assert.ok(html.includes('fqg-ring-svg'), 'dist/dashboard.html missing fqg-ring-svg');
    assert.ok(html.includes('fqg-5h-section'), 'dist/dashboard.html missing fqg-5h-section');
    assert.ok(html.includes('fqg-freepool-card'), 'dist/dashboard.html missing fqg-freepool-card');
    assert.ok(
      /母号账号 5 小时额度|\\u6bcd\\u53f7\\u8d26\\u53f7 5 \\u5c0f\\u65f6\\u989d\\u5ea6/i.test(html),
      'dist/dashboard.html missing Master 5h quota label'
    );
    logPass(`1. UI bundle built cleanly (${(sizeBytes / 1024).toFixed(1)} KB)`);

    // 2. Manifest & config validation
    const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    const allowedPluginKeys = new Set([
      'name', 'description', 'logo', 'suggestedPrompts', 'displayName',
      'version', 'author', 'homepage', 'repository', 'disabled',
    ]);
    for (const k of Object.keys(pluginJson)) {
      assert.ok(allowedPluginKeys.has(k), `Unknown plugin.json key: ${k}`);
    }
    assert.equal(pluginJson.name, 'family-quota-guard');
    assert.equal(pluginJson.suggestedPrompts.length, 3);
    assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, pluginJson.logo)));

    const mcpJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
    assert.ok(mcpJson.mcpServers.quota.command === 'node');

    const hooksJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks.json'), 'utf8'));
    assert.ok(hooksJson['family-quota-guard-enforcement'].PreInvocation.length === 1);
    assert.ok(hooksJson['family-quota-guard-enforcement'].PreToolUse.length === 1);
    assert.ok(hooksJson['family-quota-guard-enforcement'].PostInvocation.length === 1);
    assert.ok(hooksJson['family-quota-guard-enforcement'].Stop.length === 1);
    assert.ok(hooksJson['family-quota-guard-enforcement'].SessionStart.length === 1);

    const wranglerToml = fs.readFileSync(path.join(PLUGIN_ROOT, 'cloudflare-worker', 'wrangler.toml'), 'utf8');
    assert.ok(wranglerToml.includes('new_sqlite_classes = ["FamilyGroupDO"]'));

    const jt = encodeJoinToken({
      workerUrl: 'https://example.workers.dev/',
      familyId: 'fam_test',
      inviteCode: 'INV-12345-ABCDE',
      familyName: '测试家庭',
      geminiWeeklyLimitPct: 30,
      thirdPartyWeeklyLimitPct: 10,
    });
    const decodedJt = decodeJoinToken(jt);
    assert.equal(decodedJt.workerUrl, 'https://example.workers.dev');
    assert.equal(decodedJt.familyId, 'fam_test');
    assert.equal(decodedJt.inviteCode, 'INV-12345-ABCDE');
    logPass('2. Manifests, hooks.json, wrangler.toml, and join token codec validated');

    // 3. Real agy usage --json collector test
    const realSnap = await collectAgyUsage({ timeoutMs: 25000 });
    assert.equal(typeof realSnap.gemini.weeklyRemainingFraction, 'number');
    assert.ok(realSnap.gemini.weeklyRemainingFraction >= 0 && realSnap.gemini.weeklyRemainingFraction <= 1);
    assert.equal(typeof realSnap.thirdParty.weeklyRemainingFraction, 'number');
    assert.ok(realSnap.gemini.weeklyResetTime, 'gemini weeklyResetTime should exist');
    logPass(`3. Real agy usage --json collected (Gemini ${(realSnap.gemini.weeklyRemainingFraction * 100).toFixed(1)}%, 3P ${(realSnap.thirdParty.weeklyRemainingFraction * 100).toFixed(1)}%)`);

    // 4. Cloudflare Worker Core + Local HTTP E2E
    const mock = await startMockWorkerServer();
    try {
      const health = await api(mock.url, '/healthz');
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);

      const gReset1 = '2026-12-31T00:00:00Z';
      const tReset1 = '2026-12-28T00:00:00Z';
      const initRes = await api(mock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_e2e',
          familyName: '测试家庭组',
          displayName: '母号',
          mode: 'shared_pool',
          reserveFloorPct: { gemini: 20, thirdParty: 20 },
          offlinePolicy: { mode: 'grace_strict', graceMinutes: 10 },
          snapshot: {
            gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: gReset1, fiveHourRemainingFraction: 1.0 },
            thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: tReset1, fiveHourRemainingFraction: 1.0 },
          },
        },
      });
      assert.equal(initRes.status, 201);
      const { masterToken, masterMemberId } = initRes.data;

      // Duplicate init -> 409
      const dupInit = await api(mock.url, '/api/families/init', {
        method: 'POST',
        body: { familyId: 'fam_e2e' },
      });
      assert.equal(dupInit.status, 409);

      // Master creates invite
      const invRes = await api(mock.url, '/api/families/fam_e2e/invites', {
        method: 'POST',
        token: masterToken,
        body: { label: '成员A', geminiWeeklyLimitPct: 24, thirdPartyWeeklyLimitPct: 50, maxUses: 2 },
      });
      assert.equal(invRes.status, 201);
      const inviteCode = invRes.data.invite.code;

      // Join Member A and Member B
      const joinA = await api(mock.url, '/api/families/fam_e2e/join', {
        method: 'POST',
        body: { inviteCode, displayName: '成员A' },
      });
      const joinB = await api(mock.url, '/api/families/fam_e2e/join', {
        method: 'POST',
        body: { inviteCode, displayName: '成员B' },
      });
      assert.equal(joinA.status, 201);
      assert.equal(joinB.status, 201);
      const tokenA = joinA.data.memberToken;
      const memberIdA = joinA.data.memberId;
      const tokenB = joinB.data.memberToken;

      // Member cannot call master endpoints -> 403
      const forbid = await api(mock.url, '/api/families/fam_e2e/policy', {
        method: 'PATCH',
        token: tokenA,
        body: { mode: 'individual' },
      });
      assert.equal(forbid.status, 403);

      // Single active member attribution: Member A turn + drop 1.00 -> 0.90 = 10%
      const repA1 = await api(mock.url, '/api/families/fam_e2e/report', {
        method: 'POST',
        token: tokenA,
        body: {
          events: [{ turnId: 't-a-1', bucket: 'gemini', model: 'gemini-4-neon', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 250, costUnits: 2000 }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.90, weeklyResetTime: gReset1 } },
        },
      });
      assert.equal(repA1.status, 200);
      assert.equal(repA1.data.memberState.usage.gemini.attributedUsedPct, 10);

      // Concurrent 2-member attribution: A=3000, B=1000, drop 0.90 -> 0.70 (20%) => A +15% (=25%), B +5% (=5%)
      await api(mock.url, '/api/families/fam_e2e/report', {
        method: 'POST',
        token: tokenA,
        body: { events: [{ turnId: 't-a-2', bucket: 'gemini', costUnits: 3000, inputTokens: 1500, outputTokens: 100 }] },
      });
      await api(mock.url, '/api/families/fam_e2e/report', {
        method: 'POST',
        token: tokenB,
        body: {
          events: [{ turnId: 't-b-1', bucket: 'gemini', costUnits: 1000, inputTokens: 500, outputTokens: 50 }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.70, weeklyResetTime: gReset1 } },
        },
      });
      // Also record some thirdParty usage on A so we can test independent bucket rollover
      await api(mock.url, '/api/families/fam_e2e/report', {
        method: 'POST',
        token: tokenA,
        body: {
          events: [{ turnId: 't-a-3p', bucket: 'thirdParty', costUnits: 500, inputTokens: 300, outputTokens: 50 }],
          snapshot: { thirdParty: { weeklyRemainingFraction: 0.85, weeklyResetTime: tReset1 } },
        },
      });

      const masterState1 = await api(mock.url, '/api/families/fam_e2e/state', { token: masterToken });
      const viewA1 = masterState1.data.members.find((m) => m.memberId === memberIdA);
      const viewB1 = masterState1.data.members.find((m) => m.memberId === joinB.data.memberId);
      assert.equal(viewA1.usage.gemini.attributedUsedPct, 25);
      assert.equal(viewB1.usage.gemini.attributedUsedPct, 5);
      assert.equal(viewA1.usage.thirdParty.attributedUsedPct, 15);

      // Unattributed pool drop: 0.70 -> 0.65 (5%) with zero pending
      await api(mock.url, '/api/families/fam_e2e/report', {
        method: 'POST',
        token: masterToken,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.65, weeklyResetTime: gReset1 } } },
      });
      const masterState2 = await api(mock.url, '/api/families/fam_e2e/state', { token: masterToken });
      assert.equal(masterState2.data.poolState.gemini.unattributedUsedPct, 5);
      assert.ok(masterState2.data.anomalies.length >= 1, 'Expected unattributed drop anomaly');

      // 5. Real Hook Subprocess Tests with Member A (Gemini 25% >= limit 24%; 3P 15% < limit 50%)
      const memberDataDir = path.join(tmpRoot, 'member-a-data');
      const masterDataDir = path.join(tmpRoot, 'master-data');
      fs.mkdirSync(memberDataDir, { recursive: true });
      fs.mkdirSync(masterDataDir, { recursive: true });

      // 5a. Unconfigured hook -> {}
      const unconfHook = await runHook('PreInvocation', { conversationId: 'c0', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      assert.deepEqual(unconfHook.parsed, {});

      // Write Member A config
      fs.writeFileSync(path.join(memberDataDir, 'config.json'), JSON.stringify({
        role: 'member',
        workerUrl: mock.url,
        familyId: 'fam_e2e',
        memberId: memberIdA,
        displayName: '成员A',
        token: tokenA,
        configuredAt: new Date().toISOString(),
      }));
      fs.writeFileSync(path.join(masterDataDir, 'config.json'), JSON.stringify({
        role: 'master',
        workerUrl: mock.url,
        familyId: 'fam_e2e',
        memberId: masterMemberId,
        displayName: '母号',
        token: masterToken,
        configuredAt: new Date().toISOString(),
      }));

      // 5b. Member A over Gemini limit -> strictly terminated with valid protojson
      const blockG = await runHook('PreInvocation', { conversationId: 'c1', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      assertStrictPreInvocationSchema(blockG.parsed);
      assert.equal(blockG.parsed.terminationBehavior, 'terminate');
      assert.ok(blockG.parsed.injectSteps[0].errorMessage.userMessage.includes('Gemini'));

      // 5c. Member A with Claude model (3P still under limit 50%) -> allowed!
      const allow3p = await runHook('PreInvocation', { conversationId: 'c2', invocationNum: 0, modelName: 'claude-sonnet-5.5' }, memberDataDir);
      assertStrictPreInvocationSchema(allow3p.parsed);
      assert.deepEqual(allow3p.parsed, {});

      // 5d. PreToolUse denies run_command when blocked on cached decision, exempts own plugin tool
      await runHook('PreInvocation', { conversationId: 'c3', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      const denyTool = await runHook('PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } } }, memberDataDir);
      assert.equal(denyTool.parsed.decision, 'deny');
      const allowSelf = await runHook('PreToolUse', { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'family-quota-guard_quota', ToolName: 'quota_status' } } }, memberDataDir);
      assert.deepEqual(allowSelf.parsed, {});

      // 5e. Pause & Resume
      await api(mock.url, `/api/families/fam_e2e/members/${memberIdA}`, {
        method: 'PATCH',
        token: masterToken,
        body: { paused: true, geminiWeeklyLimitPct: 80 },
      });
      // Force stale sync timestamp so hook refreshes from server
      const stPause = JSON.parse(fs.readFileSync(path.join(memberDataDir, 'state.json'), 'utf8'));
      stPause.lastSuccessfulSyncAt = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(path.join(memberDataDir, 'state.json'), JSON.stringify(stPause));

      const blockPaused = await runHook('PreInvocation', { conversationId: 'c4', invocationNum: 0, modelName: 'claude-sonnet-5.5' }, memberDataDir);
      assert.equal(blockPaused.parsed.terminationBehavior, 'terminate');
      assert.ok(blockPaused.parsed.injectSteps[0].errorMessage.userMessage.includes('暂停'));

      await api(mock.url, `/api/families/fam_e2e/members/${memberIdA}`, {
        method: 'PATCH',
        token: masterToken,
        body: { paused: false },
      });
      stPause.lastSuccessfulSyncAt = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(path.join(memberDataDir, 'state.json'), JSON.stringify(stPause));
      const allowResumed = await runHook('PreInvocation', { conversationId: 'c5', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      assert.deepEqual(allowResumed.parsed, {});

      // 5f. Reserve floor removed (v1.3.3): legacy reserveFloorPct=20 normalized to 0%, so 18% remaining allows Member A!
      await api(mock.url, '/api/families/fam_e2e/report', {
        method: 'POST',
        token: masterToken,
        body: {
          events: [{ turnId: 't-m-1', bucket: 'gemini', costUnits: 5000, inputTokens: 1000, outputTokens: 200 }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.18, weeklyResetTime: gReset1 } },
        },
      });
      const stFloor = JSON.parse(fs.readFileSync(path.join(memberDataDir, 'state.json'), 'utf8'));
      stFloor.lastSuccessfulSyncAt = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(path.join(memberDataDir, 'state.json'), JSON.stringify(stFloor));
      const allowNoFloor = await runHook('PreInvocation', { conversationId: 'c6', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      assert.deepEqual(allowNoFloor.parsed, {}, 'v1.3.3 must not block member on reserve floor when personal cap still has headroom');
      const allowMaster = await runHook('PreInvocation', { conversationId: 'c7', invocationNum: 0, modelName: 'gemini-4-neon' }, masterDataDir);
      assert.deepEqual(allowMaster.parsed, {});

      // Independent bucket weekly rollover: advance ONLY Gemini resetTime
      const gReset2 = '2027-01-07T00:00:00Z';
      const rolloverRes = await api(mock.url, '/api/families/fam_e2e/report', {
        method: 'POST',
        token: masterToken,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.99, weeklyResetTime: gReset2 } } },
      });
      assert.deepEqual(rolloverRes.data.rollovers, ['gemini']);
      const afterRollover = await api(mock.url, '/api/families/fam_e2e/state', { token: masterToken });
      const viewA2 = afterRollover.data.members.find((m) => m.memberId === memberIdA);
      assert.equal(viewA2.usage.gemini.attributedUsedPct, 0, 'Gemini should reset');
      assert.equal(viewA2.usage.thirdParty.attributedUsedPct, 15, '3P should stay preserved!');
      assert.equal(afterRollover.data.history.length, 1);

      // Individual mode test
      await api(mock.url, '/api/families/fam_e2e/policy', {
        method: 'PATCH',
        token: masterToken,
        body: { mode: 'individual' },
      });
      await api(mock.url, `/api/families/fam_e2e/members/${memberIdA}`, {
        method: 'PATCH',
        token: masterToken,
        body: { geminiWeeklyLimitPct: 50 },
      });
      const indRep = await api(mock.url, '/api/families/fam_e2e/report', {
        method: 'POST',
        token: tokenA,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.40, weeklyResetTime: gReset2 } } },
      });
      assert.equal(indRep.data.memberState.usage.gemini.usedPct, 60);
      assert.equal(indRep.data.allowed, false);

      // Switch back to shared_pool & generous limit for offline grace + PostInvocation tests
      await api(mock.url, '/api/families/fam_e2e/policy', {
        method: 'PATCH',
        token: masterToken,
        body: { mode: 'shared_pool', offlinePolicy: { mode: 'grace_strict', graceMinutes: 10 } },
      });
      const rejectedReset = await api(mock.url, `/api/families/fam_e2e/members/${memberIdA}`, {
        method: 'PATCH',
        token: masterToken,
        body: { resetUsage: true },
      });
      assert.equal(rejectedReset.status, 400);
      assert.equal(rejectedReset.data.code, 'MANUAL_RESET_REMOVED');
      await api(mock.url, `/api/families/fam_e2e/members/${memberIdA}`, {
        method: 'PATCH',
        token: masterToken,
        body: { geminiWeeklyLimitPct: 80 },
      });
      // Refresh member cache online once
      const stReset = JSON.parse(fs.readFileSync(path.join(memberDataDir, 'state.json'), 'utf8'));
      stReset.lastSuccessfulSyncAt = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(path.join(memberDataDir, 'state.json'), JSON.stringify(stReset));
      const okOnline = await runHook('PreInvocation', { conversationId: 'c8', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      assert.deepEqual(okOnline.parsed, {});

      logPass('4. Worker E2E: auth, 100%/proportional attribution, anomaly, rollover, individual mode');

      // 5g. Stop mock server to test offline grace vs expired strict block + PostInvocation outbox queueing
      const portUrl = mock.url;
      await mock.close();

      // Within 10-min grace (lastSuccessfulSyncAt = 2 min ago) -> allowed + one-time warning!
      const stOff1 = JSON.parse(fs.readFileSync(path.join(memberDataDir, 'state.json'), 'utf8'));
      stOff1.lastSuccessfulSyncAt = new Date(Date.now() - 2 * 60_000).toISOString();
      fs.writeFileSync(path.join(memberDataDir, 'state.json'), JSON.stringify(stOff1));
      const graceWarn = await runHook('PreInvocation', { conversationId: 'c-grace', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      assertStrictPreInvocationSchema(graceWarn.parsed);
      assert.ok(graceWarn.parsed.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown?.includes('离线宽限'));
      // Repeated call in same conversation is debounced -> {}
      const graceDebounced = await runHook('PreInvocation', { conversationId: 'c-grace', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      assert.deepEqual(graceDebounced.parsed, {});

      // PostInvocation parses fixture transcript.jsonl without double-counting and queues to outbox.jsonl
      const fixtureTranscript = path.join(tmpRoot, 'transcript.jsonl');
      fs.writeFileSync(fixtureTranscript, [
        JSON.stringify({ step_index: 1, source: 'MODEL', model: 'gemini-4-neon', input_tokens: 1000, cache_read_tokens: 200, output_tokens: 300, created_at: new Date().toISOString() }),
        JSON.stringify({ step_index: 2, source: 'MODEL', model: 'gemini-4-neon', input_tokens: 500, cache_read_tokens: 0, output_tokens: 100, created_at: new Date().toISOString() }),
      ].join('\n') + '\n');
      await runHook('PostInvocation', { conversationId: 'c-tx', transcriptPath: fixtureTranscript, modelName: 'gemini-4-neon' }, memberDataDir);
      const outbox1 = readOutbox(memberDataDir);
      assert.equal(outbox1.length, 1, 'Expected 1 aggregated turn event in outbox');
      // Calling PostInvocation again with unchanged transcript must NOT double-count
      await runHook('PostInvocation', { conversationId: 'c-tx', transcriptPath: fixtureTranscript, modelName: 'gemini-4-neon' }, memberDataDir);
      const outbox2 = readOutbox(memberDataDir);
      assert.equal(outbox2.length, 1, 'Repeated PostInvocation must not duplicate transcript events');

      // Offline grace expired (11 min ago) -> strictly terminated + PreToolUse deny!
      const stOff2 = JSON.parse(fs.readFileSync(path.join(memberDataDir, 'state.json'), 'utf8'));
      stOff2.lastSuccessfulSyncAt = new Date(Date.now() - 11 * 60_000).toISOString();
      fs.writeFileSync(path.join(memberDataDir, 'state.json'), JSON.stringify(stOff2));
      const graceExpired = await runHook('PreInvocation', { conversationId: 'c-exp', invocationNum: 0, modelName: 'gemini-4-neon' }, memberDataDir);
      assertStrictPreInvocationSchema(graceExpired.parsed);
      assert.equal(graceExpired.parsed.terminationBehavior, 'terminate');
      assert.ok(graceExpired.parsed.injectSteps[0].errorMessage.userMessage.includes('离线超过宽限期'));
      const toolDenyExpired = await runHook('PreToolUse', { toolCall: { name: 'run_command' } }, memberDataDir);
      assert.equal(toolDenyExpired.parsed.decision, 'deny');

      // Verify idempotency of outbox event format via a fresh controller
      const recheckStorage = new MemoryStorage();
      const recheckCtrl = new FamilyGroupController(recheckStorage, {});
      const rInit = await recheckCtrl.fetch(new Request('http://local/api/families/init', {
        method: 'POST',
        body: JSON.stringify({ familyId: 'fam_idem' }),
      })).then((r) => r.json());
      const r1 = await recheckCtrl.fetch(new Request('http://local/api/families/fam_idem/report', {
        method: 'POST',
        headers: { authorization: `Bearer ${rInit.masterToken}` },
        body: JSON.stringify({ events: outbox2 }),
      })).then((r) => r.json());
      const r2 = await recheckCtrl.fetch(new Request('http://local/api/families/fam_idem/report', {
        method: 'POST',
        headers: { authorization: `Bearer ${rInit.masterToken}` },
        body: JSON.stringify({ events: outbox2 }),
      })).then((r) => r.json());
      assert.equal(r1.acceptedTurnIds.length, 1);
      assert.equal(r2.duplicateTurnIds.length, 1);
      assert.ok(portUrl.startsWith('http://127.0.0.1:'));

      logPass('5. Hook subprocess contract: block/allow, reserve floor, pause/resume, offline grace/expire, PreToolUse exempt, PostInvocation dedup');
    } catch (e) {
      try { await mock.close(); } catch {}
      throw e;
    }

    // 6. MCP Server stdio smoke test
    const mcpDataDir = path.join(tmpRoot, 'mcp-data');
    fs.mkdirSync(mcpDataDir, { recursive: true });
    await runMcpSmokeTest(mcpDataDir);

    // 7. Regression tests for pre-join transcript leak, bounded pending estimate, and 0%-drop pending clear
    const regTxPath = path.join(tmpRoot, 'reg-transcript.jsonl');
    const configuredAtMs = Date.parse('2026-12-24T14:23:00Z');
    fs.writeFileSync(regTxPath, [
      JSON.stringify({ step_index: 1, source: 'MODEL', model: 'gemini-4-neon', input_tokens: 5000000, cache_read_tokens: 10000000, output_tokens: 500000, created_at: '2026-12-24T14:00:00Z' }),
      JSON.stringify({ step_index: 2, source: 'MODEL', model: 'gemini-4-neon', input_tokens: 4000000, cache_read_tokens: 8000000, output_tokens: 400000, created_at: '2026-12-24T14:24:00Z' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', model: 'gemini-4-neon', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 200, created_at: '2026-12-24T14:25:00Z' }),
    ].join('\n') + '\n');
    const regExtracted = extractNewTranscriptEvents({
      transcriptPath: regTxPath,
      conversationId: 'c-reg',
      modelFallback: 'gemini-4-neon',
      minTimestampMs: configuredAtMs,
      initialNumSteps: 3, // skips step_index 1 & 2 (<= 2)
    });
    assert.equal(regExtracted.events.length, 1, 'Expected only step_index 3 after initialNumSteps=3');
    assert.equal(regExtracted.events[0].inputTokens, 1000);
    // Also verify timestamp filter even without initialNumSteps
    const regTsOnly = extractNewTranscriptEvents({
      transcriptPath: regTxPath,
      conversationId: 'c-reg-ts',
      modelFallback: 'gemini-4-neon',
      minTimestampMs: configuredAtMs,
    });
    assert.equal(regTsOnly.events.length, 1);
    assert.equal(regTsOnly.events[0].inputTokens, 4001000, 'Pre-join step 1 (14:00) must be skipped by minTimestampMs');

    const regStorage = new MemoryStorage();
    const regCtrl = new FamilyGroupController(regStorage, {});
    const regInit = await regCtrl.fetch(new Request('http://local/api/families/init', {
      method: 'POST',
      body: JSON.stringify({
        familyId: 'fam_reg',
        snapshot: {
          gemini: { weeklyRemainingFraction: 0.97, weeklyResetTime: '2026-12-31T13:23:26Z' },
          thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: '2026-12-26T09:02:47Z' },
        },
      }),
    })).then((r) => r.json());
    const regInv = await regCtrl.fetch(new Request('http://local/api/families/fam_reg/invites', {
      method: 'POST',
      headers: { authorization: `Bearer ${regInit.masterToken}` },
      body: JSON.stringify({ geminiWeeklyLimitPct: 60, thirdPartyWeeklyLimitPct: 50 }),
    })).then((r) => r.json());
    const regJoin = await regCtrl.fetch(new Request('http://local/api/families/fam_reg/join', {
      method: 'POST',
      body: JSON.stringify({ inviteCode: regInv.invite.code, displayName: '新成员' }),
    })).then((r) => r.json());

    // Pre-joinedAt event must be accepted (turnId acked) without adding tokens or pendingCostUnits
    const preJoinTs = new Date(Date.now() - 3600_000).toISOString();
    const preJoinRep = await regCtrl.fetch(new Request('http://local/api/families/fam_reg/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${regJoin.memberToken}` },
      body: JSON.stringify({
        events: [{ turnId: 'old-turn-1', bucket: 'gemini', inputTokens: 80000000, outputTokens: 10000000, costUnits: 441000000, timestamp: preJoinTs }],
      }),
    })).then((r) => r.json());
    assert.deepEqual(preJoinRep.acceptedTurnIds, ['old-turn-1']);
    assert.equal(preJoinRep.memberState.usage.gemini.tokens.input, 0);
    assert.equal(preJoinRep.memberState.usage.gemini.pendingCostUnits, 0);

    // Huge post-join uncalibrated pendingCostUnits MUST stay capped (<= 1.0%) and NOT block 60% cap
    const hugeRep = await regCtrl.fetch(new Request('http://local/api/families/fam_reg/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${regJoin.memberToken}` },
      body: JSON.stringify({
        events: [{ turnId: 'huge-turn-1', bucket: 'gemini', inputTokens: 50000000, outputTokens: 10000000, costUnits: 500000000, timestamp: new Date().toISOString() }],
      }),
    })).then((r) => r.json());
    assert.ok(hugeRep.memberState.usage.gemini.usedPct <= 1.0, `Expected capped <= 1.0%, got ${hugeRep.memberState.usage.gemini.usedPct}`);
    assert.equal(hugeRep.allowed, true);

    // Fresh 0%-drop snapshot clears stale pendingCostUnits back to 0
    const zeroDropRep = await regCtrl.fetch(new Request('http://local/api/families/fam_reg/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${regJoin.memberToken}` },
      body: JSON.stringify({
        snapshot: { gemini: { weeklyRemainingFraction: 0.97, weeklyResetTime: '2026-12-31T13:23:26Z' } },
      }),
    })).then((r) => r.json());
    assert.equal(zeroDropRep.memberState.usage.gemini.pendingCostUnits, 0);
    assert.equal(zeroDropRep.memberState.usage.gemini.usedPct, 0);

    // Bonus/gift reset tests (unchanged reset_time) + storage pruning test
    const bonusResetTimeG = '2026-12-31T13:23:26Z';
    const bonusResetTime3p = '2026-12-26T09:02:47Z';
    const bStorage = new MemoryStorage();
    const bCtrl = new FamilyGroupController(bStorage, {});
    const bInit = await bCtrl.fetch(new Request('http://local/api/families/init', {
      method: 'POST',
      body: JSON.stringify({
        familyId: 'fam_bonus',
        snapshot: {
          gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: bonusResetTimeG },
          thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: bonusResetTime3p },
        },
      }),
    })).then((r) => r.json());
    const bInv = await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/invites', {
      method: 'POST',
      headers: { authorization: `Bearer ${bInit.masterToken}` },
      body: JSON.stringify({ geminiWeeklyLimitPct: 60, thirdPartyWeeklyLimitPct: 50, maxUses: 2 }),
    })).then((r) => r.json());
    const bJoinA = await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/join', {
      method: 'POST',
      body: JSON.stringify({ inviteCode: bInv.invite.code, displayName: '成员A' }),
    })).then((r) => r.json());
    const bJoinB = await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/join', {
      method: 'POST',
      body: JSON.stringify({ inviteCode: bInv.invite.code, displayName: '成员B' }),
    })).then((r) => r.json());

    // Record usage: A=3% Gemini + 10% 3P, B=1% Gemini (pool Gemini=0.96, 3P=0.90)
    await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${bJoinA.memberToken}` },
      body: JSON.stringify({ events: [
        { turnId: 'bg-a1', bucket: 'gemini', inputTokens: 1000, outputTokens: 100, costUnits: 3000, timestamp: new Date().toISOString() },
        { turnId: 'bt-a1', bucket: 'thirdParty', inputTokens: 500, outputTokens: 100, costUnits: 1000, timestamp: new Date().toISOString() },
      ] }),
    }));
    await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${bJoinB.memberToken}` },
      body: JSON.stringify({
        events: [{ turnId: 'bg-b1', bucket: 'gemini', inputTokens: 500, outputTokens: 50, costUnits: 1000, timestamp: new Date().toISOString() }],
        snapshot: {
          gemini: { weeklyRemainingFraction: 0.96, weeklyResetTime: bonusResetTimeG },
          thirdParty: { weeklyRemainingFraction: 0.90, weeklyResetTime: bonusResetTime3p },
        },
      }),
    }));

    // Tiny upward jitter (0.96 -> 0.965) must NOT trigger bonus reset
    const jitterRep = await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${bInit.masterToken}` },
      body: JSON.stringify({ snapshot: { gemini: { weeklyRemainingFraction: 0.965, weeklyResetTime: bonusResetTimeG } } }),
    })).then((r) => r.json());
    assert.deepEqual(jitterRep.rollovers, [], 'Minor upward jitter must not reset members');

    // Case A: Bonus reset restoring back to 100% with UNCHANGED reset_time -> resets ALL members' Gemini only
    const bonusFullRep = await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${bInit.masterToken}` },
      body: JSON.stringify({ snapshot: { gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: bonusResetTimeG } } }),
    })).then((r) => r.json());
    assert.deepEqual(bonusFullRep.rollovers, ['gemini']);
    const bState1 = await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/state', {
      headers: { authorization: `Bearer ${bInit.masterToken}` },
    })).then((r) => r.json());
    const bA1 = bState1.members.find((m) => m.memberId === bJoinA.memberId);
    const bB1 = bState1.members.find((m) => m.memberId === bJoinB.memberId);
    assert.equal(bA1.usage.gemini.attributedUsedPct, 0);
    assert.equal(bA1.usage.gemini.tokens.input, 0);
    assert.equal(bB1.usage.gemini.attributedUsedPct, 0);
    assert.equal(bA1.usage.thirdParty.attributedUsedPct, 10, '3P must stay untouched during Gemini bonus reset');
    assert.equal(bState1.history[0].reason, 'bonus_reset');

    // Case B: Mid-cycle +10% jump (0.70 -> 0.80) with unchanged reset_time -> resets ALL members
    await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${bJoinA.memberToken}` },
      body: JSON.stringify({
        events: [{ turnId: 'bg-a2', bucket: 'gemini', inputTokens: 2000, outputTokens: 200, costUnits: 5000, timestamp: new Date().toISOString() }],
        snapshot: { gemini: { weeklyRemainingFraction: 0.70, weeklyResetTime: bonusResetTimeG } },
      }),
    }));
    const bonusJumpRep = await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${bInit.masterToken}` },
      body: JSON.stringify({ snapshot: { gemini: { weeklyRemainingFraction: 0.80, weeklyResetTime: bonusResetTimeG } } }),
    })).then((r) => r.json());
    assert.deepEqual(bonusJumpRep.rollovers, ['gemini']);
    const bState2 = await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/state', {
      headers: { authorization: `Bearer ${bInit.masterToken}` },
    })).then((r) => r.json());
    assert.equal(bState2.members.find((m) => m.memberId === bJoinA.memberId).usage.gemini.attributedUsedPct, 0);
    assert.equal(bState2.history[0].reason, 'bonus_reset');

    // Storage pruning: insert 40 revoked/expired invites -> capped to <= 30 & compact JSON (< 50 KB)
    const rawState = await bStorage.get('family_state_v1');
    for (let i = 0; i < 40; i++) {
      rawState.invites[`INV-OLD-${String(i).padStart(2, '0')}`] = {
        code: `INV-OLD-${String(i).padStart(2, '0')}`,
        label: `old-${i}`,
        limits: { gemini: 20, thirdParty: 20 },
        maxUses: 1,
        usedCount: 0,
        revoked: true,
        createdAt: new Date(Date.now() - i * 3600_000).toISOString(),
        expiresAt: new Date(Date.now() - 86400_000).toISOString(),
      };
    }
    await bStorage.put('family_state_v1', rawState);
    await bCtrl.fetch(new Request('http://local/api/families/fam_bonus/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${bInit.masterToken}` },
      body: JSON.stringify({ status: 'active' }),
    }));
    const prunedState = await bStorage.get('family_state_v1');
    const inviteCount = Object.keys(prunedState.invites).length;
    const stateBytes = Buffer.byteLength(JSON.stringify(prunedState), 'utf8');
    assert.ok(inviteCount <= 30, `Expected invites <= 30 after pruning, got ${inviteCount}`);
    assert.ok(stateBytes < 50 * 1024, `Expected compact state < 50 KB, got ${stateBytes}`);

    assert.ok(compareSemver('1.1.0', '1.0.1') > 0);
    assert.ok(compareSemver('1.0.1', '1.0.1') === 0);
    assert.ok(compareSemver('1.0.9', '1.0.10') < 0);
    assert.ok(compareSemver('v2.0.0', '1.9.9') > 0);

    // End-to-end non-Git hot-update test via local mock Worker relay serving a real zip of PLUGIN_ROOT
    const updStage = path.join(tmpRoot, 'upd-stage', 'FamilyGroup-main');
    const updZip = path.join(tmpRoot, 'update.zip');
    fs.mkdirSync(updStage, { recursive: true });
    for (const f of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md', 'package.json']) {
      fs.copyFileSync(path.join(PLUGIN_ROOT, f), path.join(updStage, f));
    }
    for (const d of ['assets', 'dist', 'hooks', 'rules', 'skills', 'src']) {
      fs.cpSync(path.join(PLUGIN_ROOT, d), path.join(updStage, d), { recursive: true });
    }
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${updStage.replace(/'/g, "''")}' -DestinationPath '${updZip.replace(/'/g, "''")}' -Force`,
      ],
      { windowsHide: true }
    );
    const updZipBuf = fs.readFileSync(updZip);
    const relayServer = http.createServer((req, res) => {
      if (req.url.endsWith('/updates/latest')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          repoSlug: 'TomSonny/FamilyGroup',
          repoUrl: 'https://github.com/TomSonny/FamilyGroup',
          branch: 'main',
          remoteVersion: pluginJson.version,
          remoteSha: 'abc1234',
          commitMessage: 'Test relay update',
          viaWorkerProxy: true,
        }));
        return;
      }
      if (req.url.includes('/updates/archive')) {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(updZipBuf);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => relayServer.listen(0, '127.0.0.1', r));
    try {
      const relayPort = relayServer.address().port;
      const fakePlugin = path.join(tmpRoot, 'fake-member-plugin');
      const fakeData = path.join(tmpRoot, 'fake-member-data');
      fs.mkdirSync(path.join(fakePlugin, 'node_modules'), { recursive: true });
      fs.mkdirSync(fakeData, { recursive: true });
      const realPkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
      fs.writeFileSync(path.join(fakePlugin, 'plugin.json'), JSON.stringify({ name: 'family-quota-guard', version: '1.0.0' }));
      fs.writeFileSync(path.join(fakePlugin, 'package.json'), JSON.stringify({ name: realPkg.name, version: '1.0.0', type: 'module', private: true, dependencies: realPkg.dependencies }));
      fs.writeFileSync(path.join(fakePlugin, 'node_modules', 'sentinel.txt'), 'KEEP_NODE_MODULES');
      fs.writeFileSync(path.join(fakeData, 'config.json'), JSON.stringify({
        role: 'member',
        workerUrl: `http://127.0.0.1:${relayPort}`,
        familyId: 'fam_upd',
        token: 'tok_upd',
      }));

      const checkInfo = await checkForUpdate({ pluginRoot: fakePlugin, dataDir: fakeData });
      assert.equal(checkInfo.hasUpdate, true);
      assert.equal(checkInfo.source, 'worker_proxy');
      assert.equal(checkInfo.remoteVersion, pluginJson.version);

      const applyRes = await applyHotUpdate({ pluginRoot: fakePlugin, dataDir: fakeData, triggerMcpReload: false });
      assert.equal(applyRes.updated, true);
      assert.equal(applyRes.newVersion, pluginJson.version);
      assert.equal(applyRes.depsReinstalled, false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(fakePlugin, 'plugin.json'), 'utf8')).version, pluginJson.version);
      assert.ok(fs.existsSync(path.join(fakePlugin, 'dist', 'dashboard.html')));
      assert.equal(fs.readFileSync(path.join(fakePlugin, 'node_modules', 'sentinel.txt'), 'utf8'), 'KEEP_NODE_MODULES');
      assert.equal(JSON.parse(fs.readFileSync(path.join(fakeData, 'config.json'), 'utf8')).token, 'tok_upd');
    } finally {
      await new Promise((r) => relayServer.close(() => r()));
    }

    logPass('7. Regression tests: pre-join filter, bounded pending cap, 0%-drop clear, bonus reset, storage pruning, semver, worker relay hot-update');

    // 7b. Unattributed quota arbitration tests (Worker API + QuotaManager)
    const arbMock = await startMockWorkerServer();
    try {
      const gR1 = '2026-12-31T00:00:00Z';
      const tR1 = '2026-12-28T00:00:00Z';
      const arbInit = await api(arbMock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_arb',
          familyName: '仲裁测试组',
          displayName: '母号',
          mode: 'shared_pool',
          reserveFloorPct: { gemini: 10, thirdParty: 10 },
          snapshot: {
            gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: gR1 },
            thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: tR1 },
          },
        },
      });
      assert.equal(arbInit.status, 201);
      const arbMasterTok = arbInit.data.masterToken;
      const arbMasterId = arbInit.data.masterMemberId;

      const arbInv = await api(arbMock.url, '/api/families/fam_arb/invites', {
        method: 'POST',
        token: arbMasterTok,
        body: { label: '成员', geminiWeeklyLimitPct: 25, thirdPartyWeeklyLimitPct: 50, maxUses: 2 },
      });
      const arbJoinA = await api(arbMock.url, '/api/families/fam_arb/join', {
        method: 'POST',
        body: { inviteCode: arbInv.data.invite.code, displayName: '成员A' },
      });
      const arbJoinB = await api(arbMock.url, '/api/families/fam_arb/join', {
        method: 'POST',
        body: { inviteCode: arbInv.data.invite.code, displayName: '成员B' },
      });
      const idA = arbJoinA.data.memberId;
      const tokA = arbJoinA.data.memberToken;
      const idB = arbJoinB.data.memberId;

      // Give Member A 24% Gemini usage first, then drop 5% unattributed Gemini and 6% unattributed 3P
      await api(arbMock.url, '/api/families/fam_arb/report', {
        method: 'POST',
        token: tokA,
        body: {
          events: [{ turnId: 'arb-t1', bucket: 'gemini', costUnits: 2400, inputTokens: 1000, outputTokens: 100 }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.76, weeklyResetTime: gR1 } },
        },
      });
      await api(arbMock.url, '/api/families/fam_arb/report', {
        method: 'POST',
        token: arbMasterTok,
        body: {
          snapshot: {
            gemini: { weeklyRemainingFraction: 0.71, weeklyResetTime: gR1 },
            thirdParty: { weeklyRemainingFraction: 0.94, weeklyResetTime: tR1 },
          },
        },
      });

      // 1. Non-master cannot arbitrate
      const nonMasterArb = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: tokA,
        body: { bucket: 'gemini' },
      });
      assert.equal(nonMasterArb.status, 403);
      assert.equal(nonMasterArb.data.code, 'MASTER_ONLY');

      // 2. Default full even split of 5% Gemini across 3 members -> [1.67, 1.67, 1.66]
      const arbG = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'gemini', note: '网页端消耗全员平摊' },
      });
      assert.equal(arbG.status, 200);
      assert.equal(arbG.data.arbitration.distributedPct, 5);
      assert.equal(arbG.data.arbitration.remainingUnattributedPct, 0);
      assert.equal(arbG.data.arbitration.memberCount, 3);
      assert.deepEqual(
        arbG.data.arbitration.allocations.map((a) => a.sharePct),
        [1.67, 1.67, 1.66]
      );
      const sumShares = arbG.data.arbitration.allocations.reduce((s, a) => s + Math.round(a.sharePct * 100), 0);
      assert.equal(sumShares, 500);
      assert.equal(arbG.data.state.poolState.gemini.unattributedUsedPct, 0);

      const gMaster = arbG.data.state.members.find((m) => m.memberId === arbMasterId);
      const gA = arbG.data.state.members.find((m) => m.memberId === idA);
      const gB = arbG.data.state.members.find((m) => m.memberId === idB);
      assert.equal(gMaster.usage.gemini.arbitratedUsedPct, 1.67);
      assert.equal(gA.usage.gemini.arbitratedUsedPct, 1.67);
      assert.equal(gA.usage.gemini.attributedUsedPct, 25.67);
      assert.equal(gB.usage.gemini.arbitratedUsedPct, 1.66);

      // Member A (25.67% >= 25%) immediately blocked on authorize
      const authA = await api(arbMock.url, '/api/families/fam_arb/authorize', {
        method: 'POST',
        token: tokA,
        body: { bucket: 'gemini' },
      });
      assert.equal(authA.data.allowed, false);
      assert.equal(authA.data.code, 'MEMBER_LIMIT_EXCEEDED');

      // Gemini anomaly marked resolved; audit event recorded
      const gAnom = arbG.data.state.anomalies.find((a) => a.bucket === 'gemini' && a.type === 'unattributed_drop');
      assert.ok(gAnom?.resolvedAt, 'Gemini unattributed_drop anomaly should be resolved');
      assert.equal(gAnom.resolution, 'arbitrated');
      const arbEvt = arbG.data.state.events.find((e) => e.type === 'quota_arbitrated');
      assert.ok(arbEvt, 'Expected quota_arbitrated audit event');
      assert.equal(arbEvt.note, '网页端消耗全员平摊');
      assert.equal(arbEvt.allocations.length, 3);

      // 3. Re-arbitrating 0% -> 400 NO_UNATTRIBUTED_QUOTA
      const emptyArb = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'gemini' },
      });
      assert.equal(emptyArb.status, 400);
      assert.equal(emptyArb.data.code, 'NO_UNATTRIBUTED_QUOTA');

      // 4. Validation errors on 3P (6% unattributed available)
      const badBucket = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'unknown_bucket' },
      });
      assert.equal(badBucket.status, 400);
      assert.equal(badBucket.data.code, 'INVALID_BUCKET');

      const overAmt = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'thirdParty', amountPct: 7 },
      });
      assert.equal(overAmt.status, 400);
      assert.equal(overAmt.data.code, 'AMOUNT_EXCEEDS_UNATTRIBUTED');

      const badAmt = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'thirdParty', amountPct: -1 },
      });
      assert.equal(badAmt.status, 400);
      assert.equal(badAmt.data.code, 'INVALID_AMOUNT');

      const tinyAmt = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'thirdParty', amountPct: 0.001 },
      });
      assert.equal(tinyAmt.status, 400);
      assert.equal(tinyAmt.data.code, 'INVALID_AMOUNT');

      const emptyMembers = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'thirdParty', memberIds: [] },
      });
      assert.equal(emptyMembers.status, 400);
      assert.equal(emptyMembers.data.code, 'NO_TARGET_MEMBERS');

      const missingMember = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'thirdParty', memberIds: ['mem_missing'] },
      });
      assert.equal(missingMember.status, 404);
      assert.equal(missingMember.data.code, 'MEMBER_NOT_FOUND');

      // 5. Partial arbitration: 2% of 6% 3P with includeMaster: false -> A+1%, B+1%, Master+0%, remaining 4%, anomaly still unresolved
      const partialArb = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'thirdParty', amountPct: 2, includeMaster: false },
      });
      assert.equal(partialArb.status, 200);
      assert.equal(partialArb.data.arbitration.remainingUnattributedPct, 4);
      assert.equal(partialArb.data.state.members.find((m) => m.memberId === arbMasterId).usage.thirdParty.arbitratedUsedPct, 0);
      assert.equal(partialArb.data.state.members.find((m) => m.memberId === idA).usage.thirdParty.arbitratedUsedPct, 1);
      assert.equal(partialArb.data.state.members.find((m) => m.memberId === idB).usage.thirdParty.arbitratedUsedPct, 1);
      const tAnomMid = partialArb.data.state.anomalies.find((a) => a.bucket === 'thirdParty' && a.type === 'unattributed_drop');
      assert.ok(!tAnomMid?.resolvedAt, 'Partial arbitration must leave thirdParty anomaly unresolved');

      // 6. QuotaManager.arbitrateUnattributed end-to-end with deduplicated memberIds: [idB, idB] charges B 4% once & resolves anomaly
      const arbMgrDataDir = path.join(tmpRoot, 'arb-mgr-data');
      fs.mkdirSync(arbMgrDataDir, { recursive: true });
      fs.writeFileSync(path.join(arbMgrDataDir, 'config.json'), JSON.stringify({
        role: 'master',
        workerUrl: arbMock.url,
        familyId: 'fam_arb',
        memberId: arbMasterId,
        displayName: '母号',
        token: arbMasterTok,
        configuredAt: new Date().toISOString(),
      }));
      const arbManager = new QuotaManager(arbMgrDataDir);
      const mgrRes = await arbManager.arbitrateUnattributed({
        bucket: 'thirdParty',
        amountPct: 4,
        memberIds: [idB, idB],
        note: '指定成员B承担余下4%',
      });
      assert.equal(mgrRes.arbitration.memberCount, 1);
      assert.equal(mgrRes.arbitration.allocations[0].memberId, idB);
      assert.equal(mgrRes.arbitration.allocations[0].sharePct, 4);
      assert.equal(mgrRes.status.poolState.thirdParty.unattributedUsedPct, 0);
      assert.equal(mgrRes.status.members.find((m) => m.memberId === idB).usage.thirdParty.arbitratedUsedPct, 5);
      assert.equal(arbManager.getSafeSummaryForModel(mgrRes.status).unresolvedAnomaliesCount, 0);
      const tAnomDone = mgrRes.status.anomalies.find((a) => a.bucket === 'thirdParty' && a.type === 'unattributed_drop');
      assert.ok(tAnomDone?.resolvedAt, 'Full remaining arbitration must resolve thirdParty anomaly');

      // 7. Individual mode rejects arbitration
      await api(arbMock.url, '/api/families/fam_arb/policy', {
        method: 'PATCH',
        token: arbMasterTok,
        body: { mode: 'individual' },
      });
      const indArb = await api(arbMock.url, '/api/families/fam_arb/arbitrate', {
        method: 'POST',
        token: arbMasterTok,
        body: { bucket: 'gemini' },
      });
      assert.equal(indArb.status, 400);
      assert.equal(indArb.data.code, 'ARBITRATION_SHARED_POOL_ONLY');

      // 8. Cycle rollover on Gemini archives arbitratedUsedPct and resets Gemini only
      await api(arbMock.url, '/api/families/fam_arb/policy', {
        method: 'PATCH',
        token: arbMasterTok,
        body: { mode: 'shared_pool' },
      });
      const gR2 = '2027-01-07T00:00:00Z';
      const rollRes = await api(arbMock.url, '/api/families/fam_arb/report', {
        method: 'POST',
        token: arbMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: gR2 } } },
      });
      assert.deepEqual(rollRes.data.rollovers, ['gemini']);
      const postRoll = await api(arbMock.url, '/api/families/fam_arb/state', { token: arbMasterTok });
      assert.equal(postRoll.data.history[0].members.find((m) => m.memberId === idA).arbitratedUsedPct, 1.67);
      assert.equal(postRoll.data.members.find((m) => m.memberId === idA).usage.gemini.arbitratedUsedPct, 0);
      assert.equal(postRoll.data.members.find((m) => m.memberId === idB).usage.thirdParty.arbitratedUsedPct, 5);
    } finally {
      await arbMock.close();
    }
    logPass('7b. Unattributed quota arbitration: RBAC, exact split, block, anomaly resolve, validation, QuotaManager, rollover');

    // 7c. Interception hardening & attribution leak regression tests
    const hardMock = await startMockWorkerServer();
    try {
      const gFar = new Date(Date.now() + 5 * 86400_000).toISOString();
      const tFar = new Date(Date.now() + 5 * 86400_000).toISOString();
      const hInit = await api(hardMock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_hard',
          familyName: '加固测试组',
          mode: 'shared_pool',
          reserveFloorPct: { gemini: 10, thirdParty: 10 },
          snapshot: {
            gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: gFar },
            thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: tFar },
          },
        },
      });
      const hMasterTok = hInit.data.masterToken;
      const hInv = await api(hardMock.url, '/api/families/fam_hard/invites', {
        method: 'POST',
        token: hMasterTok,
        body: { geminiWeeklyLimitPct: 60, thirdPartyWeeklyLimitPct: 50, maxUses: 1 },
      });
      const hJoin = await api(hardMock.url, '/api/families/fam_hard/join', {
        method: 'POST',
        body: { inviteCode: hInv.data.invite.code, displayName: '成员H' },
      });
      const hTok = hJoin.data.memberToken;
      const hId = hJoin.data.memberId;

      // Put Member H at Gemini 20%/60% (allowed) and 3P 50%/50% (blocked)
      await api(hardMock.url, '/api/families/fam_hard/report', {
        method: 'POST',
        token: hTok,
        body: {
          events: [
            { turnId: 'h-g1', bucket: 'gemini', costUnits: 2000, inputTokens: 1000, outputTokens: 100 },
            { turnId: 'h-t1', bucket: 'thirdParty', costUnits: 5000, inputTokens: 1000, outputTokens: 100 },
          ],
          snapshot: {
            gemini: { weeklyRemainingFraction: 0.80, weeklyResetTime: gFar },
            thirdParty: { weeklyRemainingFraction: 0.50, weeklyResetTime: tFar },
          },
        },
      });

      const hDataDir = path.join(tmpRoot, 'hard-member-data');
      fs.mkdirSync(hDataDir, { recursive: true });
      fs.writeFileSync(path.join(hDataDir, 'config.json'), JSON.stringify({
        role: 'member',
        workerUrl: hardMock.url,
        familyId: 'fam_hard',
        memberId: hId,
        displayName: '成员H',
        token: hTok,
        configuredAt: new Date().toISOString(),
      }));

      // Explicit 3P blocked
      const blk3p = await runHook('PreInvocation', { conversationId: 'c-h1', invocationNum: 0, modelName: 'claude-opus-5.5' }, hDataDir);
      assertStrictPreInvocationSchema(blk3p.parsed);
      assert.equal(blk3p.parsed.terminationBehavior, 'terminate');

      // Unknown / auto / empty blocked conservatively when a bucket is restricted
      const blkAuto = await runHook('PreInvocation', { conversationId: 'c-h2', invocationNum: 0, modelName: 'auto' }, hDataDir);
      assertStrictPreInvocationSchema(blkAuto.parsed);
      assert.equal(blkAuto.parsed.terminationBehavior, 'terminate');
      assert.ok(blkAuto.parsed.injectSteps[0].errorMessage.userMessage.includes('auto'));
      assert.ok(blkAuto.parsed.injectSteps[0].errorMessage.userMessage.includes('切换'));

      const blkEmpty = await runHook('PreInvocation', { conversationId: 'c-h3', invocationNum: 0, modelName: '' }, hDataDir);
      assertStrictPreInvocationSchema(blkEmpty.parsed);
      assert.equal(blkEmpty.parsed.terminationBehavior, 'terminate');

      // Explicit Gemini allowed -> records lastInvocationContext for conv c-ok-g
      const okG = await runHook('PreInvocation', { conversationId: 'c-ok-g', invocationNum: 0, modelName: 'gemini-4-neon' }, hDataDir);
      assert.deepEqual(okG.parsed, {});

      // PreToolUse with empty modelName on same conv c-ok-g allowed via lastInvocationContext
      const toolOkSame = await runHook('PreToolUse', { conversationId: 'c-ok-g', modelName: '', toolCall: { name: 'run_command' } }, hDataDir);
      assert.deepEqual(toolOkSame.parsed, {});

      // PreToolUse with empty modelName on different/empty conv denied
      const toolDenyOther = await runHook('PreToolUse', { conversationId: 'c-other', modelName: '', toolCall: { name: 'run_command' } }, hDataDir);
      assert.equal(toolDenyOther.parsed.decision, 'deny');
      const toolDenyNoConv = await runHook('PreToolUse', { modelName: '', toolCall: { name: 'run_command' } }, hDataDir);
      assert.equal(toolDenyNoConv.parsed.decision, 'deny');

      // Blackhole Worker + non-empty outbox: single timeout (no double cascade), finishes < 4.5s and blocks locally
      const openSockets = new Set();
      const bhServer = http.createServer((_req, _res) => {
        // Intentionally never reply
      });
      bhServer.on('connection', (sock) => {
        openSockets.add(sock);
        sock.on('close', () => openSockets.delete(sock));
      });
      await new Promise((r) => bhServer.listen(0, '127.0.0.1', r));
      try {
        const bhPort = bhServer.address().port;
        const bhDataDir = path.join(tmpRoot, 'bh-data');
        fs.mkdirSync(bhDataDir, { recursive: true });
        fs.writeFileSync(path.join(bhDataDir, 'config.json'), JSON.stringify({
          role: 'member',
          workerUrl: `http://127.0.0.1:${bhPort}`,
          familyId: 'fam_hard',
          memberId: hId,
          displayName: '成员H',
          token: hTok,
          configuredAt: new Date().toISOString(),
        }));
        const cachedSt = JSON.parse(fs.readFileSync(path.join(hDataDir, 'state.json'), 'utf8'));
        cachedSt.lastSuccessfulSyncAt = new Date(Date.now() - 2 * 60_000).toISOString();
        fs.writeFileSync(path.join(bhDataDir, 'state.json'), JSON.stringify(cachedSt));
        fs.writeFileSync(path.join(bhDataDir, 'outbox.jsonl'), JSON.stringify({
          turnId: 'bh-t1',
          bucket: 'thirdParty',
          model: 'claude-opus-5.5',
          inputTokens: 100,
          outputTokens: 50,
          costUnits: 300,
          timestamp: new Date().toISOString(),
        }) + '\n');

        const t0 = Date.now();
        const bhRes = await runHook('PreInvocation', { conversationId: 'c-bh', invocationNum: 0, modelName: 'claude-opus-5.5' }, bhDataDir);
        const elapsedMs = Date.now() - t0;
        assertStrictPreInvocationSchema(bhRes.parsed);
        assert.equal(bhRes.parsed.terminationBehavior, 'terminate');
        assert.ok(elapsedMs < 8000, `Expected single-timeout PreInvocation < 8000ms, got ${elapsedMs}ms`);
      } finally {
        for (const s of openSockets) s.destroy();
        await new Promise((r) => bhServer.close(() => r()));
      }

      // Cross-member 0%-drop snapshot at T+30s must NOT wipe Member A's pendingCostUnits
      const tBase = Date.parse('2026-12-26T08:00:00Z');
      const rState = createInitialFamilyState({ familyId: 'fam_pending', familyName: '延迟归因测试', nowIso: new Date(tBase).toISOString() });
      const rReset = '2026-12-31T00:00:00Z';
      rState.pool.gemini.remainingFraction = 1.0;
      rState.pool.gemini.cycleResetTime = rReset;
      rState.members.m_master = {
        memberId: 'm_master',
        displayName: '母号',
        role: 'master',
        limits: { gemini: null, thirdParty: null },
        buckets: { gemini: createEmptyBucketStats(), thirdParty: createEmptyBucketStats() },
      };
      rState.members.m_a = {
        memberId: 'm_a',
        displayName: '成员A',
        role: 'member',
        limits: { gemini: 60, thirdParty: 50 },
        buckets: {
          gemini: { ...createEmptyBucketStats(), pendingCostUnits: 10000, lastReportedAt: new Date(tBase).toISOString() },
          thirdParty: createEmptyBucketStats(),
        },
      };
      reconcileBucketSnapshot(rState, rState.members.m_master, 'gemini', { weeklyRemainingFraction: 1.0, weeklyResetTime: rReset }, new Date(tBase + 30_000).toISOString());
      assert.equal(rState.members.m_a.buckets.gemini.pendingCostUnits, 10000, 'Cross-member 0%-drop at T+30s must keep pendingCostUnits');
      reconcileBucketSnapshot(rState, rState.members.m_master, 'gemini', { weeklyRemainingFraction: 0.95, weeklyResetTime: rReset }, new Date(tBase + 60_000).toISOString());
      assert.equal(rState.members.m_a.buckets.gemini.attributedUsedPct, 5, 'Drop at T+60s must attribute 100% to Member A');
      assert.equal(rState.pool.gemini.unattributedUsedPct, 0, 'Expected 0% unattributed drop');
      // Verify stale >5min pending IS cleared on 0%-drop
      rState.members.m_a.buckets.gemini.pendingCostUnits = 5000;
      rState.members.m_a.buckets.gemini.lastReportedAt = new Date(tBase).toISOString();
      reconcileBucketSnapshot(rState, rState.members.m_master, 'gemini', { weeklyRemainingFraction: 0.95, weeklyResetTime: rReset }, new Date(tBase + 360_000).toISOString());
      assert.equal(rState.members.m_a.buckets.gemini.pendingCostUnits, 0, 'Stale >5min pendingCostUnits should be cleared on 0%-drop');
    } finally {
      await hardMock.close();
    }
    logPass('7c. Interception hardening: unknown/auto fail-safe, PreToolUse context, single-timeout offline block, cross-member 5m pending grace');

    // 7d. 4-hour pre-reset reminder & Shared Free Quota Pool E2E tests
    const fpMock = await startMockWorkerServer();
    try {
      const gFar = new Date(Date.now() + 5 * 86400_000).toISOString();
      const tFar = new Date(Date.now() + 5 * 86400_000).toISOString();
      const tSoon = new Date(Date.now() + 2 * 3600_000).toISOString();
      const fpInit = await api(fpMock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_fp',
          familyName: '自由池测试组',
          mode: 'shared_pool',
          reserveFloorPct: { gemini: 10, thirdParty: 20 },
          snapshot: {
            gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: gFar },
            thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: tFar },
          },
        },
      });
      const fpMasterTok = fpInit.data.masterToken;
      const fpMasterId = fpInit.data.masterMemberId;

      const fpInvA = await api(fpMock.url, '/api/families/fam_fp/invites', {
        method: 'POST',
        token: fpMasterTok,
        body: { geminiWeeklyLimitPct: 24, thirdPartyWeeklyLimitPct: 50, maxUses: 1 },
      });
      const fpInvC = await api(fpMock.url, '/api/families/fam_fp/invites', {
        method: 'POST',
        token: fpMasterTok,
        body: { geminiWeeklyLimitPct: 30, thirdPartyWeeklyLimitPct: 0, maxUses: 1 },
      });
      const fpJoinA = await api(fpMock.url, '/api/families/fam_fp/join', {
        method: 'POST',
        body: { inviteCode: fpInvA.data.invite.code, displayName: '成员A' },
      });
      const fpJoinC = await api(fpMock.url, '/api/families/fam_fp/join', {
        method: 'POST',
        body: { inviteCode: fpInvC.data.invite.code, displayName: '成员C' },
      });
      const fpTokA = fpJoinA.data.memberToken;
      const fpIdA = fpJoinA.data.memberId;
      const fpTokC = fpJoinC.data.memberToken;

      // Attribute Member A: Gemini 25%/24% (blocked), 3P 50%/50% (would be blocked outside Free Pool)
      await api(fpMock.url, '/api/families/fam_fp/report', {
        method: 'POST',
        token: fpTokA,
        body: {
          events: [
            { turnId: 'fp-g1', bucket: 'gemini', costUnits: 2500, inputTokens: 1000, outputTokens: 100 },
            { turnId: 'fp-t1', bucket: 'thirdParty', costUnits: 5000, inputTokens: 1000, outputTokens: 100 },
          ],
          snapshot: {
            gemini: { weeklyRemainingFraction: 0.75, weeklyResetTime: gFar },
            thirdParty: { weeklyRemainingFraction: 0.50, weeklyResetTime: tFar },
          },
        },
      });

      // Advance time perception: 3P now has 18% remaining (<= 20% floor) and resets in 2h (< 4h window)
      const stRaw = await fpMock.storage.get('family_state_v1');
      stRaw.pool.thirdParty.cycleResetTime = tSoon;
      stRaw.pool.thirdParty.remainingFraction = 0.18;
      await fpMock.storage.put('family_state_v1', stRaw);

      // 1. Member A on claude-opus-5.5 -> allowed via Free Pool!
      const authFpA = await api(fpMock.url, '/api/families/fam_fp/authorize', {
        method: 'POST',
        token: fpTokA,
        body: { modelName: 'claude-opus-5.5' },
      });
      assert.equal(authFpA.data.allowed, true);
      assert.equal(authFpA.data.code, 'OK_FREE_POOL');
      assert.equal(authFpA.data.poolState.thirdParty.freePool.active, true);
      assert.equal(authFpA.data.poolState.thirdParty.freePool.allocatedPct, 18);
      assert.equal(authFpA.data.poolState.thirdParty.freePool.remainingPct, 18);
      assert.equal(authFpA.data.poolState.thirdParty.resetNotice.active, true);
      assert.equal(authFpA.data.poolState.gemini.freePool.active, false);

      // Member A on gemini-4-neon -> STILL blocked!
      const authFpAG = await api(fpMock.url, '/api/families/fam_fp/authorize', {
        method: 'POST',
        token: fpTokA,
        body: { modelName: 'gemini-4-neon' },
      });
      assert.equal(authFpAG.data.allowed, false);
      assert.equal(authFpAG.data.code, 'MEMBER_LIMIT_EXCEEDED');

      // 2. Member C (limitPct = 0) allowed when freePoolAllowZeroCapMembers: true, blocked when false
      const authCAllow = await api(fpMock.url, '/api/families/fam_fp/authorize', {
        method: 'POST',
        token: fpTokC,
        body: { modelName: 'claude-opus-5.5' },
      });
      assert.equal(authCAllow.data.allowed, true);
      assert.equal(authCAllow.data.code, 'OK_FREE_POOL');

      await api(fpMock.url, '/api/families/fam_fp/policy', {
        method: 'PATCH',
        token: fpMasterTok,
        body: { resetReleasePolicy: { freePoolAllowZeroCapMembers: false } },
      });
      const authCDeny = await api(fpMock.url, '/api/families/fam_fp/authorize', {
        method: 'POST',
        token: fpTokC,
        body: { modelName: 'claude-opus-5.5' },
      });
      assert.equal(authCDeny.data.allowed, false);
      assert.equal(authCDeny.data.code, 'BUCKET_FORBIDDEN');
      await api(fpMock.url, '/api/families/fam_fp/policy', {
        method: 'PATCH',
        token: fpMasterTok,
        body: { resetReleasePolicy: { freePoolAllowZeroCapMembers: true } },
      });

      // 3. Audit log has EXACTLY one free_pool_activated event for thirdParty
      await api(fpMock.url, '/api/families/fam_fp/heartbeat', { method: 'POST', token: fpMasterTok, body: { status: 'active' } });
      const fpAudit = await api(fpMock.url, '/api/families/fam_fp/audit', { token: fpMasterTok });
      const fpEvents = fpAudit.data.events.filter((e) => e.type === 'free_pool_activated' && e.bucket === 'thirdParty');
      assert.equal(fpEvents.length, 1, `Expected 1 free_pool_activated event, got ${fpEvents.length}`);

      // 4. Hook PreInvocation emits 4h Free Pool reminder for BOTH Member A and Master, debounced on repeat
      const fpDataA = path.join(tmpRoot, 'fp-member-a');
      const fpDataM = path.join(tmpRoot, 'fp-master');
      fs.mkdirSync(fpDataA, { recursive: true });
      fs.mkdirSync(fpDataM, { recursive: true });
      fs.writeFileSync(path.join(fpDataA, 'config.json'), JSON.stringify({
        role: 'member',
        workerUrl: fpMock.url,
        familyId: 'fam_fp',
        memberId: fpIdA,
        displayName: '成员A',
        token: fpTokA,
        configuredAt: new Date().toISOString(),
      }));
      fs.writeFileSync(path.join(fpDataM, 'config.json'), JSON.stringify({
        role: 'master',
        workerUrl: fpMock.url,
        familyId: 'fam_fp',
        memberId: fpMasterId,
        displayName: '母号',
        token: fpMasterTok,
        configuredAt: new Date().toISOString(),
      }));
      const masterFullState = await api(fpMock.url, '/api/families/fam_fp/state', { token: fpMasterTok });
      fs.writeFileSync(path.join(fpDataM, 'state.json'), JSON.stringify({
        lastSuccessfulSyncAt: new Date().toISOString(),
        cachedPolicy: masterFullState.data.policy,
        cachedPoolState: masterFullState.data.poolState,
        cachedMemberState: masterFullState.data.memberState,
        debouncedNotices: {},
      }));

      const noticeA1 = await runHook('PreInvocation', { conversationId: 'conv-fp-a', invocationNum: 0, modelName: 'claude-opus-5.5' }, fpDataA);
      assertStrictPreInvocationSchema(noticeA1.parsed);
      const textA1 = noticeA1.parsed.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
      assert.ok(textA1.includes('共享自由额度池') && textA1.includes('重置'), `Unexpected member notice: ${textA1}`);
      const noticeA2 = await runHook('PreInvocation', { conversationId: 'conv-fp-a', invocationNum: 0, modelName: 'claude-opus-5.5' }, fpDataA);
      assert.deepEqual(noticeA2.parsed, {});

      const noticeM1 = await runHook('PreInvocation', { conversationId: 'conv-fp-m', invocationNum: 0, modelName: 'gemini-4-neon' }, fpDataM);
      assertStrictPreInvocationSchema(noticeM1.parsed);
      const textM1 = noticeM1.parsed.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
      assert.ok(textM1.includes('共享自由额度池') && textM1.includes('重置'), `Unexpected master notice: ${textM1}`);
      const noticeM2 = await runHook('PreInvocation', { conversationId: 'conv-fp-m', invocationNum: 0, modelName: 'gemini-4-neon' }, fpDataM);
      assert.deepEqual(noticeM2.parsed, {});

      // 5. Paused member STILL blocked during Free Pool
      await api(fpMock.url, `/api/families/fam_fp/members/${fpIdA}`, { method: 'PATCH', token: fpMasterTok, body: { paused: true } });
      const authPaused = await api(fpMock.url, '/api/families/fam_fp/authorize', {
        method: 'POST',
        token: fpTokA,
        body: { modelName: 'claude-opus-5.5' },
      });
      assert.equal(authPaused.data.allowed, false);
      assert.equal(authPaused.data.code, 'MEMBER_PAUSED');
      await api(fpMock.url, `/api/families/fam_fp/members/${fpIdA}`, { method: 'PATCH', token: fpMasterTok, body: { paused: false } });

      // 6. Legacy freePoolIncludeReserveFloor: false is normalized to true (v1.3.3: 100% real pool released, no floor block)
      await api(fpMock.url, '/api/families/fam_fp/policy', {
        method: 'PATCH',
        token: fpMasterTok,
        body: { resetReleasePolicy: { freePoolIncludeReserveFloor: false } },
      });
      const authNoFloorCapped = await api(fpMock.url, '/api/families/fam_fp/authorize', {
        method: 'POST',
        token: fpTokA,
        body: { modelName: 'claude-opus-5.5' },
      });
      assert.equal(authNoFloorCapped.data.allowed, true);
      assert.equal(authNoFloorCapped.data.code, 'OK_FREE_POOL');
      assert.equal(authNoFloorCapped.data.poolState.thirdParty.freePool.active, true);
      assert.equal(authNoFloorCapped.data.poolState.thirdParty.freePool.remainingPct, 18);
      assert.equal(authNoFloorCapped.data.policy.reserveFloorPct.thirdParty, 0);
      await api(fpMock.url, '/api/families/fam_fp/policy', {
        method: 'PATCH',
        token: fpMasterTok,
        body: { resetReleasePolicy: { freePoolIncludeReserveFloor: true } },
      });

      // 7. freePoolEnabled: false blocks Member A again while resetNotice stays active and Master sees reminder-only text
      await api(fpMock.url, '/api/families/fam_fp/policy', {
        method: 'PATCH',
        token: fpMasterTok,
        body: { resetReleasePolicy: { freePoolEnabled: false } },
      });
      const authFpOff = await api(fpMock.url, '/api/families/fam_fp/authorize', {
        method: 'POST',
        token: fpTokA,
        body: { modelName: 'claude-opus-5.5' },
      });
      assert.equal(authFpOff.data.allowed, false);
      assert.equal(authFpOff.data.code, 'MEMBER_LIMIT_EXCEEDED');
      assert.equal(authFpOff.data.poolState.thirdParty.resetNotice.active, true);
      const stMOff = JSON.parse(fs.readFileSync(path.join(fpDataM, 'state.json'), 'utf8'));
      stMOff.cachedPolicy = authFpOff.data.policy;
      stMOff.cachedPoolState = authFpOff.data.poolState;
      fs.writeFileSync(path.join(fpDataM, 'state.json'), JSON.stringify(stMOff));
      const noticeOnly = await runHook('PreInvocation', { conversationId: 'conv-notice-only', invocationNum: 0, modelName: 'gemini-4-neon' }, fpDataM);
      assertStrictPreInvocationSchema(noticeOnly.parsed);
      assert.ok(noticeOnly.parsed.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown?.includes('周额度重置提醒'));

      // 8. Re-enable Free Pool, consume 3% (0.18 -> 0.15) by Member A, then roll over 3P -> resets cleanly
      await api(fpMock.url, '/api/families/fam_fp/policy', {
        method: 'PATCH',
        token: fpMasterTok,
        body: { resetReleasePolicy: { freePoolEnabled: true } },
      });
      const fpUseRep = await api(fpMock.url, '/api/families/fam_fp/report', {
        method: 'POST',
        token: fpTokA,
        body: {
          events: [{ turnId: 'fp-use-1', bucket: 'thirdParty', costUnits: 1200, inputTokens: 800, outputTokens: 200 }],
          snapshot: { thirdParty: { weeklyRemainingFraction: 0.15, weeklyResetTime: tSoon } },
        },
      });
      assert.equal(fpUseRep.data.poolState.thirdParty.freePool.usedPct, 3);
      assert.equal(fpUseRep.data.memberState.usage.thirdParty.freePoolUsedPct, 3);

      const tNextWeek = new Date(Date.now() + 7 * 86400_000).toISOString();
      const fpRoll = await api(fpMock.url, '/api/families/fam_fp/report', {
        method: 'POST',
        token: fpMasterTok,
        body: { snapshot: { thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: tNextWeek } } },
      });
      assert.deepEqual(fpRoll.data.rollovers, ['thirdParty']);
      assert.equal(fpRoll.data.poolState.thirdParty.freePool.active, false);
      assert.equal(fpRoll.data.poolState.thirdParty.freePool.usedPct, 0);
      const fpAfterRoll = await api(fpMock.url, '/api/families/fam_fp/state', { token: fpMasterTok });
      const rolledA = fpAfterRoll.data.members.find((m) => m.memberId === fpIdA);
      assert.equal(rolledA.usage.thirdParty.attributedUsedPct, 0);
      assert.equal(rolledA.usage.thirdParty.freePoolUsedPct, 0);
    } finally {
      await fpMock.close();
    }
    logPass('7d. 4-hour pre-reset reminder & Shared Free Quota Pool E2E: override, zero-cap toggle, floor toggle, pause, dedup, rollover');

    // 7e. Master-exclusive 5-hour dual quota tracking (Worker + QuotaManager)
    const m5Mock = await startMockWorkerServer();
    try {
      const g5Reset = new Date(Date.now() + 3 * 3600_000).toISOString();
      const t5Reset = new Date(Date.now() + 4 * 3600_000).toISOString();
      const gWReset = new Date(Date.now() + 5 * 86400_000).toISOString();
      const tWReset = new Date(Date.now() + 6 * 86400_000).toISOString();
      const m5Init = await api(m5Mock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_m5',
          displayName: '母号',
          snapshot: {
            gemini: { weeklyRemainingFraction: 0.8, weeklyResetTime: gWReset, fiveHourRemainingFraction: 0.72, fiveHourResetTime: g5Reset },
            thirdParty: { weeklyRemainingFraction: 0.6, weeklyResetTime: tWReset, fiveHourRemainingFraction: 0.35, fiveHourResetTime: t5Reset },
          },
        },
      });
      const m5MasterTok = m5Init.data.masterToken;
      const m5MasterId = m5Init.data.masterMemberId;
      assert.equal(m5Init.data.state.poolState.gemini.masterFiveHourRemainingPct, 72);
      assert.equal(m5Init.data.state.poolState.thirdParty.masterFiveHourRemainingPct, 35);
      assert.equal(m5Init.data.state.poolState.gemini.masterFiveHourResetTime, g5Reset);
      assert.equal(m5Init.data.state.poolState.thirdParty.masterFiveHourResetTime, t5Reset);

      // Sub-member reporting different 5h fractions must NOT overwrite Master's 5h values
      const m5Inv = await api(m5Mock.url, '/api/families/fam_m5/invites', {
        method: 'POST',
        token: m5MasterTok,
        body: { geminiWeeklyLimitPct: 50, thirdPartyWeeklyLimitPct: 50 },
      });
      const m5Join = await api(m5Mock.url, '/api/families/fam_m5/join', {
        method: 'POST',
        body: { inviteCode: m5Inv.data.invite.code, displayName: '成员M5' },
      });
      await api(m5Mock.url, '/api/families/fam_m5/report', {
        method: 'POST',
        token: m5Join.data.memberToken,
        body: {
          snapshot: {
            gemini: { weeklyRemainingFraction: 0.79, weeklyResetTime: gWReset, fiveHourRemainingFraction: 0.11, fiveHourResetTime: g5Reset },
            thirdParty: { weeklyRemainingFraction: 0.59, weeklyResetTime: tWReset, fiveHourRemainingFraction: 0.99, fiveHourResetTime: t5Reset },
          },
        },
      });
      const m5State = await api(m5Mock.url, '/api/families/fam_m5/state', { token: m5MasterTok });
      assert.equal(m5State.data.poolState.gemini.fiveHourRemainingPct, 11);
      assert.equal(m5State.data.poolState.gemini.masterFiveHourRemainingPct, 72, 'Member 5h must not overwrite Master 5h (Gemini)');
      assert.equal(m5State.data.poolState.thirdParty.masterFiveHourRemainingPct, 35, 'Member 5h must not overwrite Master 5h (3P)');

      // QuotaManager exposes masterFiveHour for Master and null for member
      const m5MasterDir = path.join(tmpRoot, 'm5-master-data');
      const m5MemberDir = path.join(tmpRoot, 'm5-member-data');
      fs.mkdirSync(m5MasterDir, { recursive: true });
      fs.mkdirSync(m5MemberDir, { recursive: true });
      fs.writeFileSync(path.join(m5MasterDir, 'config.json'), JSON.stringify({
        role: 'master', workerUrl: m5Mock.url, familyId: 'fam_m5', memberId: m5MasterId, displayName: '母号', token: m5MasterTok,
      }));
      fs.writeFileSync(path.join(m5MasterDir, 'state.json'), JSON.stringify({
        cachedPolicy: m5State.data.policy,
        cachedPoolState: m5State.data.poolState,
        cachedMemberState: m5State.data.memberState,
      }));
      fs.writeFileSync(path.join(m5MemberDir, 'config.json'), JSON.stringify({
        role: 'member', workerUrl: m5Mock.url, familyId: 'fam_m5', memberId: m5Join.data.memberId, displayName: '成员M5', token: m5Join.data.memberToken,
      }));
      fs.writeFileSync(path.join(m5MemberDir, 'state.json'), JSON.stringify({
        cachedPolicy: m5State.data.policy,
        cachedPoolState: m5State.data.poolState,
      }));

      const m5MasterStatus = new QuotaManager(m5MasterDir).getLocalStatus();
      assert.equal(m5MasterStatus.masterFiveHour.gemini.remainingPct, 72);
      assert.equal(m5MasterStatus.masterFiveHour.gemini.usedPct, 28);
      assert.equal(m5MasterStatus.masterFiveHour.gemini.resetTime, g5Reset);
      assert.equal(m5MasterStatus.masterFiveHour.thirdParty.remainingPct, 35);
      assert.equal(m5MasterStatus.masterFiveHour.thirdParty.usedPct, 65);
      assert.equal(m5MasterStatus.masterFiveHour.thirdParty.resetTime, t5Reset);

      const m5MemberStatus = new QuotaManager(m5MemberDir).getLocalStatus();
      assert.equal(m5MemberStatus.masterFiveHour, null);
    } finally {
      await m5Mock.close();
    }
    logPass('7e. Master-exclusive 5h dual quota tracking: isolation from member snapshots, QuotaManager view');

    // 7f. Quota Contribution to Free Pool & Direct Member Gifting E2E
    const ctMock = await startMockWorkerServer();
    try {
      const ctReset = new Date(Date.now() + 5 * 86400_000).toISOString();
      const ctInit = await api(ctMock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_ct',
          displayName: '母号',
          reserveFloorPct: { gemini: 20, thirdParty: 20 },
          snapshot: { gemini: { weeklyRemainingFraction: 0.70, weeklyResetTime: ctReset } },
        },
      });
      const ctMasterTok = ctInit.data.masterToken;
      const ctMasterId = ctInit.data.masterMemberId;

      const mkCtMember = async (name, gCap) => {
        const inv = await api(ctMock.url, '/api/families/fam_ct/invites', {
          method: 'POST',
          token: ctMasterTok,
          body: { geminiWeeklyLimitPct: gCap, thirdPartyWeeklyLimitPct: 20 },
        });
        const j = await api(ctMock.url, '/api/families/fam_ct/join', {
          method: 'POST',
          body: { inviteCode: inv.data.invite.code, displayName: name },
        });
        return { id: j.data.memberId, token: j.data.memberToken };
      };
      const ctA = await mkCtMember('成员A', 30);
      const ctB = await mkCtMember('成员B', 20);
      const ctC = await mkCtMember('成员C', 10);
      const ctUnlim = await mkCtMember('不限成员', null);
      const ctZero = await mkCtMember('禁用成员', 0);

      // Seed usage: A=10% used (20% rem), B=20% used (blocked), C=10% used (blocked); pool remaining=60% (exact 40% used)
      const ctRaw = await ctMock.storage.get('family_state_v1');
      ctRaw.pool.gemini.remainingFraction = 0.60;
      ctRaw.pool.gemini.cycleLowestRemainingFraction = 0.60;
      ctRaw.pool.gemini.unattributedUsedPct = 0;
      ctRaw.members[ctA.id].buckets.gemini.attributedUsedPct = 10;
      ctRaw.members[ctB.id].buckets.gemini.attributedUsedPct = 20;
      ctRaw.members[ctC.id].buckets.gemini.attributedUsedPct = 10;
      await ctMock.storage.put('family_state_v1', ctRaw);

      // Verify peers directory leaks no tokens
      const peersRes = await api(ctMock.url, '/api/families/fam_ct/state', { token: ctA.token });
      assert.ok(Array.isArray(peersRes.data.peers) && peersRes.data.peers.length === 6);
      assert.ok(!JSON.stringify(peersRes.data.peers).includes('tokenHash'));
      assert.equal(peersRes.data.peers.find((x) => x.memberId === ctA.id).isSelf, true);

      // B is initially blocked
      const bBlocked = await api(ctMock.url, '/api/families/fam_ct/authorize', {
        method: 'POST',
        token: ctB.token,
        body: { modelName: 'gemini-4-neon', hookVersion: '1.3.2' },
      });
      assert.equal(bBlocked.data.allowed, false);
      assert.equal(bBlocked.data.code, 'MEMBER_LIMIT_EXCEEDED');

      // A gifts 8.25% to B -> A effLimit=21.75%, B effLimit=28.25%
      const giftRes = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST',
        token: ctA.token,
        body: { bucket: 'gemini', targetType: 'member', targetMemberId: ctB.id, amountPct: 8.25, note: '救急' },
      });
      assert.equal(giftRes.status, 200);
      assert.equal(giftRes.data.contribution.amountPct, 8.25);
      assert.equal(giftRes.data.state.memberState.effectiveLimits.gemini, 21.75);

      // B is immediately unblocked on Worker AND local hook
      const bAuthAfter = await api(ctMock.url, '/api/families/fam_ct/authorize', {
        method: 'POST',
        token: ctB.token,
        body: { modelName: 'gemini-4-neon', hookVersion: '1.3.2' },
      });
      assert.equal(bAuthAfter.data.allowed, true);
      assert.equal(bAuthAfter.data.memberState.effectiveLimits.gemini, 28.25);
      assert.equal(bAuthAfter.data.memberState.usage.gemini.giftedInPct, 8.25);

      const ctDataB = path.join(tmpRoot, 'ct-b-data');
      fs.mkdirSync(ctDataB, { recursive: true });
      fs.writeFileSync(path.join(ctDataB, 'config.json'), JSON.stringify({
        role: 'member', workerUrl: ctMock.url, familyId: 'fam_ct', memberId: ctB.id, displayName: '成员B', token: ctB.token,
      }));
      fs.writeFileSync(path.join(ctDataB, 'state.json'), JSON.stringify({
        lastSuccessfulSyncAt: new Date().toISOString(),
        cachedPolicy: bAuthAfter.data.policy,
        cachedPoolState: bAuthAfter.data.poolState,
        cachedMemberState: bAuthAfter.data.memberState,
      }));
      const bHook = await runHook('PreInvocation', { conversationId: 'conv-ct-b', invocationNum: 0, modelName: 'gemini-4-neon' }, ctDataB);
      assert.equal(bHook.parsed.terminationBehavior, undefined, 'B must be unblocked by gifted quota');

      // A contributes 6.5% to Free Pool -> A effLimit=15.25%, freePool.source='contributed'
      const fpContrib = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST',
        token: ctA.token,
        body: { bucket: 'gemini', targetType: 'free_pool', amountPct: 6.5 },
      });
      assert.equal(fpContrib.status, 200);
      assert.equal(fpContrib.data.state.memberState.effectiveLimits.gemini, 15.25);
      assert.equal(fpContrib.data.state.poolState.gemini.freePool.active, true);
      assert.equal(fpContrib.data.state.poolState.gemini.freePool.source, 'contributed');
      assert.equal(fpContrib.data.state.poolState.gemini.freePool.contributedTotalPct, 6.5);
      assert.equal(fpContrib.data.state.poolState.gemini.freePool.contributedRemainingPct, 6.5);

      // C (10%/10%) is now allowed via contributed free pool!
      const cAuth = await api(ctMock.url, '/api/families/fam_ct/authorize', {
        method: 'POST',
        token: ctC.token,
        body: { modelName: 'gemini-4-neon', hookVersion: '1.3.2' },
      });
      assert.equal(cAuth.data.allowed, true);
      assert.equal(cAuth.data.code, 'OK_FREE_POOL');
      assert.equal(cAuth.data.decision.freePoolSource, 'contributed');

      // C consumes 4% -> pool 0.60 -> 0.56; contributedUsed=4, rem=2.5, C personalUsed stays 10!
      const cRep = await api(ctMock.url, '/api/families/fam_ct/report', {
        method: 'POST',
        token: ctC.token,
        body: {
          events: [{ turnId: 'ct-c-1', bucket: 'gemini', costUnits: 1000, inputTokens: 500, outputTokens: 200 }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.56, weeklyResetTime: ctReset } },
        },
      });
      assert.equal(cRep.data.poolState.gemini.freePool.contributedUsedPct, 4);
      assert.equal(cRep.data.poolState.gemini.freePool.contributedRemainingPct, 2.5);
      assert.equal(cRep.data.memberState.usage.gemini.freePoolUsedPct, 4);
      assert.equal(cRep.data.memberState.usage.gemini.personalUsedPct, 10);

      // v1.3.3: no reserve floor — even at 18% pool remaining (legacy reserveFloorPct=20 ignored), contributed pool stays usable!
      const ctRawFloor = await ctMock.storage.get('family_state_v1');
      ctRawFloor.pool.gemini.remainingFraction = 0.18;
      await ctMock.storage.put('family_state_v1', ctRawFloor);
      const cLowPoolAllow = await api(ctMock.url, '/api/families/fam_ct/authorize', {
        method: 'POST',
        token: ctC.token,
        body: { modelName: 'gemini-4-neon', hookVersion: '1.3.3' },
      });
      assert.equal(cLowPoolAllow.data.allowed, true);
      assert.equal(cLowPoolAllow.data.code, 'OK_FREE_POOL');
      assert.equal(cLowPoolAllow.data.policy.reserveFloorPct.gemini, 0);
      // Restore pool remaining to 0.56
      ctRawFloor.pool.gemini.remainingFraction = 0.56;
      ctRawFloor.pool.gemini.cycleLowestRemainingFraction = 0.56;
      await ctMock.storage.put('family_state_v1', ctRawFloor);

      // Validations
      const selfGift = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST', token: ctA.token,
        body: { bucket: 'gemini', targetType: 'member', targetMemberId: ctA.id, amountPct: 1 },
      });
      assert.equal(selfGift.data.code, 'CANNOT_GIFT_SELF');

      const overRem = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST', token: ctA.token,
        body: { bucket: 'gemini', targetType: 'free_pool', amountPct: 9 },
      });
      assert.equal(overRem.data.code, 'AMOUNT_EXCEEDS_REMAINING');

      const unlimErr = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST', token: ctUnlim.token,
        body: { bucket: 'gemini', targetType: 'free_pool', amountPct: 1 },
      });
      assert.equal(unlimErr.data.code, 'UNLIMITED_MEMBER_CANNOT_CONTRIBUTE');

      // Paused target rejected
      await api(ctMock.url, `/api/families/fam_ct/members/${ctB.id}`, { method: 'PATCH', token: ctMasterTok, body: { paused: true } });
      const pausedTarget = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST', token: ctA.token,
        body: { bucket: 'gemini', targetType: 'member', targetMemberId: ctB.id, amountPct: 1 },
      });
      assert.equal(pausedTarget.data.code, 'TARGET_MEMBER_PAUSED');
      await api(ctMock.url, `/api/families/fam_ct/members/${ctB.id}`, { method: 'PATCH', token: ctMasterTok, body: { paused: false } });

      // 0% forbidden target respects freePoolAllowZeroCapMembers=false
      await api(ctMock.url, '/api/families/fam_ct/policy', {
        method: 'PATCH', token: ctMasterTok,
        body: { resetReleasePolicy: { freePoolAllowZeroCapMembers: false } },
      });
      const zeroForbid = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST', token: ctA.token,
        body: { bucket: 'gemini', targetType: 'member', targetMemberId: ctZero.id, amountPct: 1 },
      });
      assert.equal(zeroForbid.data.code, 'TARGET_BUCKET_FORBIDDEN');
      await api(ctMock.url, '/api/families/fam_ct/policy', {
        method: 'PATCH', token: ctMasterTok,
        body: { resetReleasePolicy: { freePoolAllowZeroCapMembers: true } },
      });

      // Recipient > 100% rejected
      await api(ctMock.url, `/api/families/fam_ct/members/${ctB.id}`, {
        method: 'PATCH', token: ctMasterTok,
        body: { geminiWeeklyLimitPct: 91 }, // eff = 91 + 8.25 = 99.25
      });
      const over100 = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST', token: ctA.token,
        body: { bucket: 'gemini', targetType: 'member', targetMemberId: ctB.id, amountPct: 1 },
      });
      assert.equal(over100.data.code, 'RECIPIENT_LIMIT_EXCEEDED');

      // Master unlimited can contribute & gift via QuotaManager
      const ctDataM = path.join(tmpRoot, 'ct-m-data');
      fs.mkdirSync(ctDataM, { recursive: true });
      fs.writeFileSync(path.join(ctDataM, 'config.json'), JSON.stringify({
        role: 'master', workerUrl: ctMock.url, familyId: 'fam_ct', memberId: ctMasterId, displayName: '母号', token: ctMasterTok,
      }));
      fs.writeFileSync(path.join(ctDataM, 'state.json'), JSON.stringify({}));
      const masterMgr = new QuotaManager(ctDataM);
      const mGift = await masterMgr.contributeQuota({
        bucket: 'gemini', targetType: 'member', targetMemberId: ctC.id, amountPct: 5, note: '母号补贴',
      });
      assert.equal(mGift.contribution.amountPct, 5);
      assert.equal(mGift.status.poolState.gemini.freePool.contributedActive, true, 'QuotaManager must preserve contributedActive outside 4h window');
      assert.equal(mGift.status.allocationSummary.gemini.allocatedPct, 131, 'allocationSummary sums finite member caps (30+91+10)');
      assert.equal(mGift.status.allocationSummary.gemini.overAllocatedPct, 31);
      assert.equal(mGift.status.allocationSummary.gemini.unlimitedCount, 2, 'master + unlimited member');

      // individual mode rejects contribute
      await api(ctMock.url, '/api/families/fam_ct/policy', { method: 'PATCH', token: ctMasterTok, body: { mode: 'individual' } });
      const indErr = await api(ctMock.url, '/api/families/fam_ct/contribute', {
        method: 'POST', token: ctA.token, body: { bucket: 'gemini', targetType: 'free_pool', amountPct: 1 },
      });
      assert.equal(indErr.data.code, 'CONTRIBUTE_SHARED_POOL_ONLY');
      await api(ctMock.url, '/api/families/fam_ct/policy', { method: 'PATCH', token: ctMasterTok, body: { mode: 'shared_pool' } });

      // Rollover resets all contribution & gift counters while preserving base limits
      const nextWeek = new Date(Date.now() + 12 * 86400_000).toISOString();
      const ctRoll = await api(ctMock.url, '/api/families/fam_ct/report', {
        method: 'POST', token: ctMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: nextWeek } } },
      });
      assert.deepEqual(ctRoll.data.rollovers, ['gemini']);
      assert.equal(ctRoll.data.poolState.gemini.freePool.contributedTotalPct, 0);
      assert.equal(ctRoll.data.poolState.gemini.freePool.contributedUsedPct, 0);
      const postA = ctRoll.data.members.find((m) => m.memberId === ctA.id);
      assert.equal(postA.limits.gemini, 30);
      assert.equal(postA.effectiveLimits.gemini, 30);
      assert.equal(postA.usage.gemini.contributedToFreePoolPct, 0);
      assert.equal(postA.usage.gemini.giftedOutPct, 0);
    } finally {
      await ctMock.close();
    }
    logPass('7f. Quota contribution to free pool & member gifting E2E: 0.01% math, reserve floor, validations, rollover, QuotaManager');

    // 7g. Hot-Update Push & Mandatory Force-Update Enforcement (incl. legacy v1.3.1 shim)
    const upMock = await startMockWorkerServer();
    try {
      const upInit = await api(upMock.url, '/api/families/init', {
        method: 'POST',
        body: { familyId: 'fam_up', displayName: '母号', clientVersion: '1.3.2' },
      });
      const upMasterTok = upInit.data.masterToken;
      const upInv = await api(upMock.url, '/api/families/fam_up/invites', {
        method: 'POST', token: upMasterTok,
        body: { geminiWeeklyLimitPct: 50, thirdPartyWeeklyLimitPct: 50 },
      });
      const upJoin = await api(upMock.url, '/api/families/fam_up/join', {
        method: 'POST',
        body: { inviteCode: upInv.data.invite.code, displayName: '老版本成员', clientVersion: '1.3.1' },
      });
      const upMemTok = upJoin.data.memberToken;
      const upMemId = upJoin.data.memberId;

      // Non-master cannot push update
      const forbidPush = await api(upMock.url, '/api/families/fam_up/updates/push', {
        method: 'POST', token: upMemTok,
        body: { minRequiredVersion: '1.3.2', forceUpdate: true },
      });
      assert.equal(forbidPush.status, 403);
      assert.equal(forbidPush.data.code, 'MASTER_ONLY');

      // Master pushes mandatory v1.3.2
      const pushRes = await api(upMock.url, '/api/families/fam_up/updates/push', {
        method: 'POST', token: upMasterTok,
        body: { minRequiredVersion: '1.3.2', forceUpdate: true, updateMessage: '请更新至1.3.2' },
      });
      assert.equal(pushRes.status, 200);
      assert.equal(pushRes.data.updatePolicy.forceUpdate, true);
      assert.equal(pushRes.data.updatePolicy.minRequiredVersion, '1.3.2');

      // Legacy v1.3.1 client hits UPDATE_REQUIRED AND receives legacyForceUpdateShim (paused=true)
      const legacyAuth = await api(upMock.url, '/api/families/fam_up/authorize', {
        method: 'POST', token: upMemTok,
        body: { modelName: 'gemini-4-neon', hookVersion: '1.3.1' },
      });
      assert.equal(legacyAuth.data.allowed, false);
      assert.equal(legacyAuth.data.code, 'UPDATE_REQUIRED');
      assert.equal(legacyAuth.data.memberState.paused, true);
      assert.equal(legacyAuth.data.memberState.legacyForceUpdateShim, true);
      assert.ok(legacyAuth.data.memberState.displayName.includes('1.3.2'));

      // Stored member in Master view is NOT mutated to paused!
      const mView = await api(upMock.url, '/api/families/fam_up/state', { token: upMasterTok });
      const mMem = mView.data.members.find((m) => m.memberId === upMemId);
      assert.equal(mMem.paused, false, 'Legacy shim must never mutate stored paused flag');
      assert.equal(mMem.updateRequired, true);

      // Once member upgrades to v1.3.2 -> immediately unblocked & shim removed
      const upgradedAuth = await api(upMock.url, '/api/families/fam_up/authorize', {
        method: 'POST', token: upMemTok,
        body: { modelName: 'gemini-4-neon', hookVersion: '1.3.2' },
      });
      assert.equal(upgradedAuth.data.allowed, true);
      assert.equal(upgradedAuth.data.memberState.paused, false);
      assert.equal(upgradedAuth.data.memberState.legacyForceUpdateShim, undefined);
      assert.equal(upgradedAuth.data.memberState.updateRequired, false);

      // Master pushes future v1.3.7 -> local v1.3.6 hook blocks with UPDATE_REQUIRED without legacy shim,
      // PreToolUse still exempts quota_hot_update and quota_open_dashboard while denying other tools
      await api(upMock.url, '/api/families/fam_up/updates/push', {
        method: 'POST', token: upMasterTok,
        body: { minRequiredVersion: '1.3.7', forceUpdate: true, updateMessage: '未来版本' },
      });
      const futureAuth = await api(upMock.url, '/api/families/fam_up/authorize', {
        method: 'POST', token: upMemTok,
        body: { modelName: 'gemini-4-neon', hookVersion: '1.3.6' },
      });
      assert.equal(futureAuth.data.allowed, false);
      assert.equal(futureAuth.data.code, 'UPDATE_REQUIRED');
      assert.equal(futureAuth.data.memberState.paused, false);
      assert.equal(futureAuth.data.memberState.legacyForceUpdateShim, undefined);

      const upDataDir = path.join(tmpRoot, 'up-mem-data');
      fs.mkdirSync(upDataDir, { recursive: true });
      fs.writeFileSync(path.join(upDataDir, 'config.json'), JSON.stringify({
        role: 'member', workerUrl: upMock.url, familyId: 'fam_up', memberId: upMemId, displayName: '成员', token: upMemTok,
      }));
      fs.writeFileSync(path.join(upDataDir, 'state.json'), JSON.stringify({
        lastSuccessfulSyncAt: new Date().toISOString(),
        cachedPolicy: futureAuth.data.policy,
        cachedPoolState: futureAuth.data.poolState,
        cachedMemberState: futureAuth.data.memberState,
      }));
      const preUpBlock = await runHook('PreInvocation', { conversationId: 'conv-up', invocationNum: 0, modelName: 'gemini-4-neon' }, upDataDir);
      assertStrictPreInvocationSchema(preUpBlock.parsed);
      assert.equal(preUpBlock.parsed.terminationBehavior, 'terminate');
      assert.ok(preUpBlock.parsed.injectSteps[0].errorMessage.userMessage.includes('1.3.7'));

      const toolOther = await runHook('PreToolUse', { toolCall: { name: 'run_command', args: {} } }, upDataDir);
      assert.equal(toolOther.parsed.decision, 'deny');
      const toolHotUp = await runHook('PreToolUse', { toolCall: { name: 'quota_hot_update', args: {} } }, upDataDir);
      assert.equal(toolHotUp.parsed.decision, undefined, 'PreToolUse must exempt quota_hot_update');

      // Clearing forceUpdate immediately unblocks
      await api(upMock.url, '/api/families/fam_up/updates/push', {
        method: 'POST', token: upMasterTok,
        body: { minRequiredVersion: '1.3.6', forceUpdate: false },
      });
      const clearedAuth = await api(upMock.url, '/api/families/fam_up/authorize', {
        method: 'POST', token: upMemTok,
        body: { modelName: 'gemini-4-neon', hookVersion: '1.3.2' },
      });
      assert.equal(clearedAuth.data.allowed, true);
    } finally {
      await upMock.close();
    }
    logPass('7g. Mandatory hot-update push E2E: RBAC, v1.3.1 legacy shim (non-mutating), UPDATE_REQUIRED hook block, exempt self-tools, upgrade unlock');

    // 7h. Non-natural reset detection & Member/Master syncNow E2E (v1.3.4)
    // 1. Proto3 zero-omission in parseAgyUsageJson
    const protoZeroSnap = parseAgyUsageJson({
      groups: [{
        name: 'Gemini',
        buckets: [
          { id: 'gemini-weekly', reset_time: '2026-12-31T12:00:00Z' },
          { id: 'gemini-5h', remaining_fraction: 0.5, reset_time: '2026-12-29T18:00:00Z' },
        ],
      }],
    });
    assert.equal(protoZeroSnap.gemini.weeklyRemainingFraction, 0, 'Proto3 omitted remaining_fraction with reset_time must parse as 0');

    const nnMock = await startMockWorkerServer();
    try {
      const rFar = new Date(Date.now() + 5 * 86400_000).toISOString();
      const rEarlier = new Date(Date.now() + 2 * 86400_000).toISOString();
      const rNewAfterReset = new Date(Date.now() + 6 * 86400_000).toISOString();

      const nnInit = await api(nnMock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_nn',
          displayName: '母号',
          snapshot: {
            gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: rFar },
            thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: rFar },
          },
        },
      });
      const nnMasterTok = nnInit.data.masterToken;
      const nnMasterId = nnInit.data.masterMemberId;
      const nnInv = await api(nnMock.url, '/api/families/fam_nn/invites', {
        method: 'POST', token: nnMasterTok,
        body: { geminiWeeklyLimitPct: 20, thirdPartyWeeklyLimitPct: 50, maxUses: 2 },
      });
      const nnJoinA = await api(nnMock.url, '/api/families/fam_nn/join', {
        method: 'POST', body: { inviteCode: nnInv.data.invite.code, displayName: '成员A' },
      });
      const nnJoinB = await api(nnMock.url, '/api/families/fam_nn/join', {
        method: 'POST', body: { inviteCode: nnInv.data.invite.code, displayName: '成员B' },
      });
      const nnTokA = nnJoinA.data.memberToken;
      const nnIdA = nnJoinA.data.memberId;
      const nnTokB = nnJoinB.data.memberToken;
      const nnIdB = nnJoinB.data.memberId;

      // 2. Small 1% usage (1.0 -> 0.99) then Member A reports 100% with weeklyResetTime: null (proto3 omission)
      await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnTokA,
        body: {
          events: [{ turnId: 'nn-a1', bucket: 'gemini', costUnits: 500, inputTokens: 100, outputTokens: 20, timestamp: new Date().toISOString() }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.99, weeklyResetTime: rFar } },
        },
      });
      // Also seed an open anomaly & tiny usage on Master/B
      const nnRaw1 = await nnMock.storage.get('family_state_v1');
      nnRaw1.members[nnMasterId].buckets.gemini.attributedUsedPct = 2;
      nnRaw1.members[nnIdB].buckets.gemini.attributedUsedPct = 3;
      nnRaw1.anomalies.unshift({ id: 'anom_nn_1', type: 'unattributed_drop', bucket: 'gemini', dropPct: 1, timestamp: new Date().toISOString() });
      await nnMock.storage.put('family_state_v1', nnRaw1);

      const nnResetNull = await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnTokA,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: null } } },
      });
      assert.deepEqual(nnResetNull.data.rollovers, ['gemini']);
      assert.equal(nnResetNull.data.poolState.gemini.cycleResetTime, null, 'Rollover with null resetTime must clear stale cycleResetTime');
      assert.ok(nnResetNull.data.poolState.gemini.lastRolloverAt);
      const nnStateAfterNull = await api(nnMock.url, '/api/families/fam_nn/state', { token: nnMasterTok });
      for (const m of nnStateAfterNull.data.members) {
        assert.equal(m.usage.gemini.attributedUsedPct, 0, `Expected ${m.displayName} Gemini reset to 0`);
      }
      assert.ok(nnStateAfterNull.data.anomalies.find((a) => a.id === 'anom_nn_1')?.resolvedAt, 'Rollover should resolve open bucket anomalies');

      // First turn after reset (1.0 -> 0.98 + new resetTime) must NOT double-rollover and attributes 2%
      const afterResetTurn = await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnTokB,
        body: {
          events: [{ turnId: 'nn-b-after', bucket: 'gemini', costUnits: 1000, inputTokens: 400, outputTokens: 100, timestamp: new Date().toISOString() }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.98, weeklyResetTime: rNewAfterReset } },
        },
      });
      assert.deepEqual(afterResetTurn.data.rollovers, []);
      assert.equal(afterResetTurn.data.memberState.usage.gemini.attributedUsedPct, 2);
      assert.equal(afterResetTurn.data.poolState.gemini.cycleResetTime, rNewAfterReset);

      // 3. Earlier reset_time shift (rNewAfterReset -> rEarlier) triggers bonus_reset across ALL members
      const earlierRep = await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.98, weeklyResetTime: rEarlier } } },
      });
      assert.deepEqual(earlierRep.data.rollovers, ['gemini']);
      assert.equal(earlierRep.data.rolloverDetails[0].reason, 'bonus_reset');
      assert.equal(earlierRep.data.poolState.gemini.cycleResetTime, rEarlier);
      assert.equal(earlierRep.data.members.find((m) => m.memberId === nnIdB).usage.gemini.attributedUsedPct, 0);

      // 4. Slow-creep guard: 0.96 -> 0.965 (no reset), then 0.965 -> 0.98 (+2% from lowest 0.96 -> bonus_reset!)
      await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnTokA,
        body: {
          events: [{ turnId: 'nn-a-drop', bucket: 'gemini', costUnits: 2000, inputTokens: 800, outputTokens: 100, timestamp: new Date().toISOString() }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.96, weeklyResetTime: rEarlier } },
        },
      });
      const creep1 = await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.965, weeklyResetTime: rEarlier } } },
      });
      assert.deepEqual(creep1.data.rollovers, [], '0.5% jitter must not trigger rollover');
      const creep2 = await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.98, weeklyResetTime: rEarlier } } },
      });
      assert.deepEqual(creep2.data.rollovers, ['gemini'], 'Cumulative +2% from cycle low must trigger bonus_reset');
      assert.equal(creep2.data.members.find((m) => m.memberId === nnIdA).usage.gemini.attributedUsedPct, 0);

      // 5. Desync self-heal: pool already 1.0 while members carry 15% -> syncing 1.0 resets everyone
      const nnRaw2 = await nnMock.storage.get('family_state_v1');
      nnRaw2.pool.gemini.remainingFraction = 1.0;
      nnRaw2.pool.gemini.cycleLowestRemainingFraction = 1.0;
      nnRaw2.members[nnIdA].buckets.gemini.attributedUsedPct = 15;
      await nnMock.storage.put('family_state_v1', nnRaw2);
      const healRep = await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnTokB,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: rEarlier } } },
      });
      assert.deepEqual(healRep.data.rollovers, ['gemini']);
      const healState = await api(nnMock.url, '/api/families/fam_nn/state', { token: nnMasterTok });
      assert.equal(healState.data.members.find((m) => m.memberId === nnIdA).usage.gemini.attributedUsedPct, 0);

      // 6. Pre-rollover outbox event arriving late is acknowledged without polluting new cycle
      const stalePreRolloverEvt = {
        turnId: 'nn-stale-pre-roll',
        bucket: 'gemini',
        inputTokens: 99999,
        outputTokens: 9999,
        costUnits: 999999,
        timestamp: new Date(Date.now() - 60_000).toISOString(),
      };
      const lateEvtRep = await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnTokA,
        body: { events: [stalePreRolloverEvt] },
      });
      assert.deepEqual(lateEvtRep.data.acceptedTurnIds, ['nn-stale-pre-roll']);
      assert.equal(lateEvtRep.data.memberState.usage.gemini.tokens.input, 0);
      assert.equal(lateEvtRep.data.memberState.usage.gemini.pendingCostUnits, 0);

      // 7. Individual mode non-natural reset (0.50 -> 1.00, reset_time: null)
      await api(nnMock.url, '/api/families/fam_nn/policy', {
        method: 'PATCH', token: nnMasterTok, body: { mode: 'individual' },
      });
      await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnTokA,
        body: {
          events: [{ turnId: 'nn-ind-1', bucket: 'gemini', inputTokens: 1234, outputTokens: 100, costUnits: 500, timestamp: new Date().toISOString() }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.50, weeklyResetTime: rFar } },
        },
      });
      const indReset = await api(nnMock.url, '/api/families/fam_nn/report', {
        method: 'POST', token: nnTokA,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: null } } },
      });
      assert.deepEqual(indReset.data.rollovers, ['gemini']);
      assert.equal(indReset.data.memberState.usage.gemini.attributedUsedPct, 0);
      assert.equal(indReset.data.memberState.usage.gemini.tokens.input, 0);
      await api(nnMock.url, '/api/families/fam_nn/policy', {
        method: 'PATCH', token: nnMasterTok, body: { mode: 'shared_pool' },
      });

      // 8. Member & Master QuotaManager.syncNow() E2E: Member triggers non-natural reset, unblocks hook, Master syncs latest
      const nnRaw3 = await nnMock.storage.get('family_state_v1');
      nnRaw3.pool.gemini.remainingFraction = 0.70;
      nnRaw3.pool.gemini.cycleLowestRemainingFraction = 0.70;
      nnRaw3.pool.gemini.cycleResetTime = rFar;
      nnRaw3.members[nnIdA].buckets.gemini.attributedUsedPct = 25; // over 20% cap -> blocked!
      nnRaw3.members[nnMasterId].buckets.gemini.attributedUsedPct = 5;
      await nnMock.storage.put('family_state_v1', nnRaw3);

      const nnMemDir = path.join(tmpRoot, 'nn-mem-dir');
      const nnMasterDir = path.join(tmpRoot, 'nn-master-dir');
      fs.mkdirSync(nnMemDir, { recursive: true });
      fs.mkdirSync(nnMasterDir, { recursive: true });
      fs.writeFileSync(path.join(nnMemDir, 'config.json'), JSON.stringify({
        role: 'member', workerUrl: nnMock.url, familyId: 'fam_nn', memberId: nnIdA, displayName: '成员A', token: nnTokA,
      }));
      fs.writeFileSync(path.join(nnMemDir, 'state.json'), JSON.stringify({
        localOfflinePending: { gemini: { costUnits: 50000, tokens: 1000 }, thirdParty: { costUnits: 0, tokens: 0 } },
        debouncedNotices: { 'reset_notice:c1:gemini:old': new Date().toISOString() },
      }));
      fs.writeFileSync(path.join(nnMasterDir, 'config.json'), JSON.stringify({
        role: 'master', workerUrl: nnMock.url, familyId: 'fam_nn', memberId: nnMasterId, displayName: '母号', token: nnMasterTok,
      }));

      const memMgr = new QuotaManager(nnMemDir, {
        collectUsageFn: async () => ({
          capturedAt: new Date().toISOString(),
          gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: rNewAfterReset },
          thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: rFar },
        }),
      });
      const memSync = await memMgr.syncNow({ collectUsage: true });
      assert.equal(memSync.lastSyncResult.ok, true);
      assert.deepEqual(memSync.lastSyncResult.rollovers, ['gemini']);
      assert.equal(memSync.syncMeta.localOfflinePending.gemini.costUnits, 0);
      assert.equal(memSync.memberState.usage.gemini.attributedUsedPct, 0);
      assert.equal(memSync.decision.allowed, true);
      const memHookAfter = await runHook('PreInvocation', { conversationId: 'conv-nn', invocationNum: 0, modelName: 'gemini-4-neon' }, nnMemDir);
      assert.deepEqual(memHookAfter.parsed, {}, 'Hook should immediately allow Member A after syncNow reset');

      const masterMgrNn = new QuotaManager(nnMasterDir, {
        collectUsageFn: async () => ({
          capturedAt: new Date().toISOString(),
          gemini: { weeklyRemainingFraction: 0.99, weeklyResetTime: rNewAfterReset },
          thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: rFar },
        }),
      });
      const masterSync = await masterMgrNn.syncNow({ collectUsage: true });
      assert.equal(masterSync.lastSyncResult.ok, true);
      assert.equal(masterSync.poolState.gemini.remainingPct, 99);
      assert.equal(masterSync.members.find((m) => m.memberId === nnIdA).usage.gemini.attributedUsedPct, 0);
      assert.equal(masterSync.members.find((m) => m.memberId === nnMasterId).usage.gemini.attributedUsedPct, 0);
    } finally {
      await nnMock.close();
    }
    logPass('7h. Non-natural reset & Member/Master syncNow E2E: proto3 zero, null resetTime, earlier shift, slow-creep, desync heal, late outbox, individual mode');

    // 7i. Remove invalid member invite tokens E2E (v1.3.4)
    const invCleanMock = await startMockWorkerServer();
    try {
      const icInit = await api(invCleanMock.url, '/api/families/init', {
        method: 'POST', body: { familyId: 'fam_inv_clean', displayName: '母号' },
      });
      const icMasterTok = icInit.data.masterToken;
      const icMasterId = icInit.data.masterMemberId;

      const mkInv = async (label, extra = {}) => {
        const res = await api(invCleanMock.url, '/api/families/fam_inv_clean/invites', {
          method: 'POST', token: icMasterTok,
          body: { label, geminiWeeklyLimitPct: 30, thirdPartyWeeklyLimitPct: 20, maxUses: 1, ...extra },
        });
        assert.equal(res.status, 201);
        return res.data.invite.code;
      };
      const codeActive = await mkInv('有效邀请');
      const codeRevoked = await mkInv('已吊销');
      const codeExhausted = await mkInv('已用尽');
      const codeExpired = await mkInv('已过期');

      // Join using codeExhausted to get a member token and exhaust it
      const icJoin = await api(invCleanMock.url, '/api/families/fam_inv_clean/join', {
        method: 'POST', body: { inviteCode: codeExhausted, displayName: '成员IC' },
      });
      assert.equal(icJoin.status, 201);
      const icMemTok = icJoin.data.memberToken;

      // Revoke codeRevoked
      await api(invCleanMock.url, `/api/families/fam_inv_clean/invites/${codeRevoked}`, {
        method: 'DELETE', token: icMasterTok,
      });
      // Force codeExpired to be expired
      const icRaw = await invCleanMock.storage.get('family_state_v1');
      icRaw.invites[codeExpired].expiresAt = new Date(Date.now() - 3600_000).toISOString();
      await invCleanMock.storage.put('family_state_v1', icRaw);

      // Non-master rejected (403 MASTER_ONLY)
      const memClear = await api(invCleanMock.url, '/api/families/fam_inv_clean/invites', {
        method: 'DELETE', token: icMemTok,
      });
      assert.equal(memClear.status, 403);
      assert.equal(memClear.data.code, 'MASTER_ONLY');
      const memPurge = await api(invCleanMock.url, `/api/families/fam_inv_clean/invites/${codeRevoked}?purge=1`, {
        method: 'DELETE', token: icMemTok,
      });
      assert.equal(memPurge.status, 403);
      assert.equal(memPurge.data.code, 'MASTER_ONLY');

      // Active invite cannot be purged directly without revoking first
      const purgeActive = await api(invCleanMock.url, `/api/families/fam_inv_clean/invites/${codeActive}?purge=1`, {
        method: 'DELETE', token: icMasterTok,
      });
      assert.equal(purgeActive.status, 400);
      assert.equal(purgeActive.data.code, 'INVITE_STILL_ACTIVE');

      const icDir = path.join(tmpRoot, 'ic-master-dir');
      fs.mkdirSync(icDir, { recursive: true });
      fs.writeFileSync(path.join(icDir, 'config.json'), JSON.stringify({
        role: 'master', workerUrl: invCleanMock.url, familyId: 'fam_inv_clean', memberId: icMasterId, displayName: '母号', token: icMasterTok,
      }));
      const icMgr = new QuotaManager(icDir);

      // Single removal of revoked invite
      const remOne = await icMgr.removeInvite(codeRevoked);
      assert.equal(remOne.removed, codeRevoked);
      assert.ok(!remOne.status.invites.some((i) => i.code === codeRevoked));
      assert.equal(remOne.status.invites.length, 3);
      assert.ok(remOne.status.events.some((e) => e.type === 'invite_removed'));

      // Batch cleanup removes exhausted + expired, preserves active
      const cleanRes = await icMgr.clearInactiveInvites();
      assert.equal(cleanRes.removedCount, 2);
      assert.deepEqual(new Set(cleanRes.removedCodes), new Set([codeExhausted, codeExpired]));
      assert.equal(cleanRes.status.invites.length, 1);
      assert.equal(cleanRes.status.invites[0].code, codeActive);
      assert.ok(cleanRes.status.events.some((e) => e.type === 'invites_cleaned'));

      // Idempotent repeat cleanup
      const cleanAgain = await icMgr.clearInactiveInvites();
      assert.equal(cleanAgain.removedCount, 0);
      assert.equal(cleanAgain.status.invites.length, 1);
      assert.equal(cleanAgain.status.invites[0].code, codeActive);
    } finally {
      await invCleanMock.close();
    }
    logPass('7i. Invalid member invite token cleanup E2E: RBAC, active guard, single remove, batch clear, idempotency');

    // 7j. Manual reset removal, cloud auto-calibration, reset-card reset & proactive startup sync E2E (v1.3.4)
    const calMock = await startMockWorkerServer();
    try {
      const cReset1 = new Date(Date.now() + 5 * 86400_000).toISOString();
      const cResetShift15m = new Date(Date.parse(cReset1) + 15 * 60_000).toISOString();
      const calInit = await api(calMock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_cal',
          displayName: '母号',
          snapshot: {
            gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: cReset1 },
            thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: cReset1 },
          },
        },
      });
      const calMasterTok = calInit.data.masterToken;
      const calMasterId = calInit.data.masterMemberId;
      const calInv = await api(calMock.url, '/api/families/fam_cal/invites', {
        method: 'POST', token: calMasterTok,
        body: { geminiWeeklyLimitPct: 20, thirdPartyWeeklyLimitPct: 50, maxUses: 2 },
      });
      const calJoinA = await api(calMock.url, '/api/families/fam_cal/join', {
        method: 'POST', body: { inviteCode: calInv.data.invite.code, displayName: '成员CalA' },
      });
      const calTokA = calJoinA.data.memberToken;
      const calIdA = calJoinA.data.memberId;

      // 1. Manual resetUsage API rejected without mutating member usage
      const cRaw1 = await calMock.storage.get('family_state_v1');
      cRaw1.pool.gemini.remainingFraction = 0.80;
      cRaw1.pool.gemini.cycleStartRemainingFraction = 1.0;
      cRaw1.pool.gemini.cycleLowestRemainingFraction = 0.80;
      cRaw1.members[calIdA].buckets.gemini.attributedUsedPct = 12;
      cRaw1.pool.gemini.unattributedUsedPct = 0; // 8% shortfall vs actual 20% used
      await calMock.storage.put('family_state_v1', cRaw1);

      const rmRes = await api(calMock.url, `/api/families/fam_cal/members/${calIdA}`, {
        method: 'PATCH', token: calMasterTok, body: { resetUsage: true },
      });
      assert.equal(rmRes.status, 400);
      assert.equal(rmRes.data.code, 'MANUAL_RESET_REMOVED');

      // 2. Cloud auto-calibration reconciles 8% missing shortfall on 0%-drop actual quota snapshot
      const calSnap = await api(calMock.url, '/api/families/fam_cal/report', {
        method: 'POST', token: calMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.80, weeklyResetTime: cReset1 } } },
      });
      assert.equal(calSnap.data.poolState.gemini.unattributedUsedPct, 8, 'Auto-calibration must fill 8% shortfall');
      assert.equal(calSnap.data.poolState.gemini.lastCalibrationDeltaPct, 8);
      assert.equal(calSnap.data.members.find((m) => m.memberId === calIdA).usage.gemini.attributedUsedPct, 12);

      // Partial bonus refill (0.70 -> 0.80) keeps cycleStartRemainingPct anchored at 100 and accounts 20% used
      const cRaw2 = await calMock.storage.get('family_state_v1');
      cRaw2.pool.gemini.remainingFraction = 0.70;
      cRaw2.pool.gemini.cycleLowestRemainingFraction = 0.70;
      cRaw2.members[calIdA].buckets.gemini.attributedUsedPct = 10;
      await calMock.storage.put('family_state_v1', cRaw2);
      const partialRefill = await api(calMock.url, '/api/families/fam_cal/report', {
        method: 'POST', token: calMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.80, weeklyResetTime: cReset1 } } },
      });
      assert.deepEqual(partialRefill.data.rollovers, ['gemini']);
      assert.equal(partialRefill.data.poolState.gemini.cycleStartRemainingPct, 100);
      assert.equal(partialRefill.data.poolState.gemini.unattributedUsedPct, 20);
      assert.ok(Math.abs(partialRefill.data.poolState.gemini.usedPct - partialRefill.data.poolState.gemini.accountedUsedPct) <= 0.05);
      const postRefillCheck = await api(calMock.url, '/api/families/fam_cal/report', {
        method: 'POST', token: calMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.80, weeklyResetTime: cReset1 } } },
      });
      assert.equal(postRefillCheck.data.poolState.gemini.unattributedUsedPct, 20, '100%-anchored partial refill keeps accounted used aligned with real 20% used');
      assert.ok(Math.abs(postRefillCheck.data.poolState.gemini.usedPct - postRefillCheck.data.poolState.gemini.accountedUsedPct) <= 0.05);

      // 3a. Reset-card manual reset from exhausted pool (0.00 -> 1.00, reset_time: null)
      const cRaw3 = await calMock.storage.get('family_state_v1');
      cRaw3.pool.gemini.remainingFraction = 0;
      cRaw3.pool.gemini.cycleStartRemainingFraction = 1;
      cRaw3.pool.gemini.cycleLowestRemainingFraction = 0;
      cRaw3.pool.gemini.cycleResetTime = cReset1;
      cRaw3.members[calIdA].buckets.gemini.attributedUsedPct = 30;
      cRaw3.members[calMasterId].buckets.gemini.attributedUsedPct = 70;
      await calMock.storage.put('family_state_v1', cRaw3);
      const cardResetFull = await api(calMock.url, '/api/families/fam_cal/report', {
        method: 'POST', token: calTokA,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: null } } },
      });
      assert.deepEqual(cardResetFull.data.rollovers, ['gemini']);
      const afterCardFull = await api(calMock.url, '/api/families/fam_cal/state', { token: calMasterTok });
      for (const m of afterCardFull.data.members) {
        assert.equal(m.usage.gemini.attributedUsedPct, 0);
      }
      assert.ok(afterCardFull.data.events.some((e) => e.type === 'bonus_reset' && e.message.includes('重置卡')));

      // 3b. Reset-card redeemed 15 min into cycle (reset_time shifted +15m, remaining slightly lower 0.95 -> 0.94)
      const cRaw4 = await calMock.storage.get('family_state_v1');
      cRaw4.pool.gemini.remainingFraction = 0.95;
      cRaw4.pool.gemini.cycleStartRemainingFraction = 1;
      cRaw4.pool.gemini.cycleLowestRemainingFraction = 0.95;
      cRaw4.pool.gemini.cycleResetTime = cReset1;
      cRaw4.members[calIdA].buckets.gemini.attributedUsedPct = 5;
      await calMock.storage.put('family_state_v1', cRaw4);
      const cardShift15 = await api(calMock.url, '/api/families/fam_cal/report', {
        method: 'POST', token: calMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.94, weeklyResetTime: cResetShift15m } } },
      });
      assert.deepEqual(cardShift15.data.rollovers, ['gemini'], '15-min reset_time shift must trigger reset-card rollover');
      assert.equal(cardShift15.data.members.find((m) => m.memberId === calIdA).usage.gemini.attributedUsedPct, 0);

      // 4a. SessionStart hook proactively syncs cloud state when member opens AGY
      const ssMemDir = path.join(tmpRoot, 'ss-mem-dir');
      fs.mkdirSync(ssMemDir, { recursive: true });
      fs.writeFileSync(path.join(ssMemDir, 'config.json'), JSON.stringify({
        role: 'member', workerUrl: calMock.url, familyId: 'fam_cal', memberId: calIdA, displayName: '成员CalA', token: calTokA,
      }));
      fs.writeFileSync(path.join(ssMemDir, 'state.json'), JSON.stringify({
        lastSuccessfulSyncAt: new Date(Date.now() - 3600_000).toISOString(),
        cachedMemberState: {
          memberId: calIdA, displayName: '成员CalA', role: 'member', paused: false,
          limits: { gemini: 20, thirdParty: 50 },
          usage: { gemini: { usedPct: 30, personalUsedPct: 30, attributedUsedPct: 30 } },
        },
        cachedDecision: { allowed: false, code: 'MEMBER_LIMIT_EXCEEDED', reason: 'stale block' },
        localOfflinePending: { gemini: { costUnits: 9000, tokens: 500 }, thirdParty: { costUnits: 0, tokens: 0 } },
      }));
      // Pre-seed refresh.lock so SessionStart debounces spawning real `agy usage --json` against mock Worker
      fs.writeFileSync(path.join(ssMemDir, 'refresh.lock'), String(Date.now()), 'utf8');
      const oldLastSeen = new Date(Date.now() - 3600_000).toISOString();
      const cRaw5 = await calMock.storage.get('family_state_v1');
      cRaw5.members[calIdA].lastSeenAt = oldLastSeen;
      await calMock.storage.put('family_state_v1', cRaw5);

      await runHook('SessionStart', { conversationId: 'conv-ss-start' }, ssMemDir);
      const ssUpdated = JSON.parse(fs.readFileSync(path.join(ssMemDir, 'state.json'), 'utf8'));
      assert.equal(ssUpdated.cachedMemberState.usage.gemini.attributedUsedPct, 0, 'SessionStart must sync fresh cloud usage');
      assert.equal(ssUpdated.cachedDecision.allowed, true, 'SessionStart must refresh cachedDecision to allowed');
      assert.equal(ssUpdated.localOfflinePending.gemini.costUnits, 0, 'SessionStart must clear stale local pending when outbox empty');
      const workerAfterSs = await calMock.storage.get('family_state_v1');
      assert.ok(Date.parse(workerAfterSs.members[calIdA].lastSeenAt) > Date.parse(oldLastSeen), 'SessionStart must update member lastSeenAt');

      // 4b. QuotaManager.startBackgroundPoller proactively syncs shortly after startup
      const pollerDir = path.join(tmpRoot, 'poller-mem-dir');
      fs.mkdirSync(pollerDir, { recursive: true });
      fs.writeFileSync(path.join(pollerDir, 'config.json'), JSON.stringify({
        role: 'member', workerUrl: calMock.url, familyId: 'fam_cal', memberId: calIdA, displayName: '成员CalA', token: calTokA,
      }));
      const pollerMgr = new QuotaManager(pollerDir, {
        collectUsageFn: async () => ({
          capturedAt: new Date().toISOString(),
          gemini: { weeklyRemainingFraction: 0.90, weeklyResetTime: cResetShift15m },
          thirdParty: { weeklyRemainingFraction: 1.0, weeklyResetTime: cReset1 },
        }),
      });
      pollerMgr.startBackgroundPoller(180_000, { syncOnStartup: true, startupDelayMs: 40 });
      await new Promise((r) => setTimeout(r, 350));
      pollerMgr.stopBackgroundPoller();
      const pollerStatus = pollerMgr.getLocalStatus();
      assert.ok(pollerStatus.syncMeta.lastSuccessfulSyncAt, 'Startup poller must sync immediately after startup');
      assert.equal(pollerStatus.poolState.gemini.remainingPct, 90, 'Startup poller must calibrate latest pool snapshot');
    } finally {
      await calMock.close();
    }
    logPass('7j. Manual reset removal, cloud auto-calibration, reset-card reset & proactive startup sync E2E');

    // 7k. Proxy transport, Free Pool vs offline timeout, contributed overflow, post-reset window, clock offset & state race
    {
      // 1) Proxy parser & bypass helpers
      assert.deepEqual(parseWindowsProxyServer('127.0.0.1:7897', 'https:'), {
        protocol: 'http:', host: '127.0.0.1', port: 7897, auth: '',
      });
      assert.deepEqual(parseWindowsProxyServer('http=127.0.0.1:8080;https=127.0.0.1:8443', 'https:'), {
        protocol: 'http:', host: '127.0.0.1', port: 8443, auth: '',
      });
      assert.equal(parseWindowsProxyServer('socks=127.0.0.1:1080', 'https:'), null);
      assert.equal(hostMatchesBypass('localhost', ''), true);
      assert.equal(hostMatchesBypass('127.0.0.1', ''), true);
      assert.equal(hostMatchesBypass('intranet', '<local>'), true);
      assert.equal(hostMatchesBypass('api.internal.local', ''), true);
      assert.equal(hostMatchesBypass('example.workers.dev', 'localhost;127.*;<local>'), false);
      assert.equal(resolveProxyForUrl('http://127.0.0.1:9999/test', {
        env: { HTTP_PROXY: 'http://127.0.0.1:7897' },
        systemProxyOverride: { source: 'windows', server: '127.0.0.1:7897', bypass: '' },
      }), null);
      assert.deepEqual(resolveProxyForUrl('https://family-quota-guard-sync.example.workers.dev/healthz', {
        env: {},
        systemProxyOverride: { source: 'windows', server: '127.0.0.1:7897', bypass: 'localhost;<local>' },
      }), { protocol: 'http:', host: '127.0.0.1', port: 7897, auth: '' });

      // 1b) Local HTTP proxy forwarding test
      let proxySawUrl = '';
      const targetSrv = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      });
      await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
      const proxySrv = http.createServer((req, res) => {
        proxySawUrl = req.url;
        const u = new URL(req.url);
        const fwd = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method }, (fres) => {
          res.writeHead(fres.statusCode || 200, fres.headers);
          fres.pipe(res);
        });
        fwd.on('error', (err) => { res.writeHead(502); res.end(err.message); });
        req.pipe(fwd);
      });
      await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
      try {
        const tPort = targetSrv.address().port;
        const pPort = proxySrv.address().port;
        const pres = await proxyFetch(`http://127.0.0.1:${tPort}/hello`, {
          proxyUrl: `http://127.0.0.1:${pPort}`,
          timeoutMs: 4000,
        });
        assert.equal(pres.ok, true);
        const pjson = await pres.json();
        assert.equal(pjson.path, '/hello');
        assert.equal(proxySawUrl, `http://127.0.0.1:${tPort}/hello`);
      } finally {
        await new Promise((r) => proxySrv.close(() => r()));
        await new Promise((r) => targetSrv.close(() => r()));
      }

      // 2) Offline grace expired (44 min ago) STILL ALLOWS open reset-window Free Pool, blocks non-free-pool bucket
      const baseNow = Date.now();
      const fpSoonIso = new Date(baseNow + 20 * 60_000).toISOString();
      const fpFarIso = new Date(baseNow + 2 * 86400_000).toISOString();
      const memberCfg = {
        role: 'member',
        workerUrl: 'https://example.workers.dev',
        familyId: 'fam_k',
        memberId: 'mem_k',
        displayName: '藏云',
        token: 'tok_k',
      };
      const baseOffState = {
        lastSuccessfulSyncAt: new Date(baseNow - 44 * 60_000).toISOString(),
        lastSyncError: '无法连接同步服务: The operation was aborted due to timeout',
        authRevoked: false,
        serverClockOffsetMs: 0,
        cachedPolicy: {
          mode: 'shared_pool',
          reserveFloorPct: { gemini: 0, thirdParty: 0 },
          offlinePolicy: { mode: 'grace_strict', graceMinutes: 10 },
          resetReleasePolicy: {
            noticeHoursBeforeReset: 4,
            freePoolEnabled: true,
            freePoolHoursBeforeReset: 4,
            freePoolIncludeReserveFloor: true,
            freePoolAllowZeroCapMembers: true,
          },
          updatePolicy: { minRequiredVersion: null, forceUpdate: false },
        },
        cachedPoolState: {
          gemini: {
            remainingPct: 39.2,
            cycleResetTime: fpSoonIso,
            lastSnapshotAt: new Date(baseNow - 5 * 60_000).toISOString(),
            pctPerCostUnit: 1e-7,
            calibratedSamples: 10,
            freePool: { enabled: true, active: true, resetWindowActive: true, contributedRawRemainingPct: 0 },
          },
          thirdParty: {
            remainingPct: 53.1,
            cycleResetTime: fpFarIso,
            lastSnapshotAt: new Date(baseNow - 5 * 60_000).toISOString(),
            pctPerCostUnit: 1e-7,
            calibratedSamples: 10,
            freePool: { enabled: true, active: false, resetWindowActive: false, contributedRawRemainingPct: 0 },
          },
        },
        cachedMemberState: {
          memberId: 'mem_k',
          displayName: '藏云',
          paused: false,
          limits: { gemini: 60, thirdParty: 50 },
          effectiveLimits: { gemini: 60, thirdParty: 50 },
          usage: {
            gemini: { usedPct: 59.6, personalUsedPct: 58.1, freePoolUsedPct: 1.5 },
            thirdParty: { usedPct: 46.8, personalUsedPct: 46.8, freePoolUsedPct: 0 },
          },
        },
        localOfflinePending: { gemini: { costUnits: 0, tokens: 0 }, thirdParty: { costUnits: 0, tokens: 0 } },
      };

      const decG = evaluateLocalDecision({ config: memberCfg, state: baseOffState, modelName: 'gemini-4-neon', nowMs: baseNow, isOffline: true });
      assert.equal(decG.allowed, true, 'Open reset-window Free Pool must stay allowed even after offline grace expires');
      assert.equal(decG.code, 'OK_FREE_POOL');
      const decT = evaluateLocalDecision({ config: memberCfg, state: baseOffState, modelName: 'claude-opus-5.5', nowMs: baseNow, isOffline: true });
      assert.equal(decT.allowed, false, 'Non-free-pool bucket must stay blocked when offline grace expires');
      assert.equal(decT.code, 'OFFLINE_GRACE_EXPIRED');
      const decEmpty = evaluateLocalDecision({ config: memberCfg, state: baseOffState, modelName: '', nowMs: baseNow, isOffline: true });
      assert.equal(decEmpty.allowed, false);
      assert.ok(decEmpty.reason.includes('共享自由额度池开放期'));

      // Paused member & revoked member & 0% cap (when disallowed) MUST remain blocked even in free pool
      const pausedState = structuredClone(baseOffState);
      pausedState.cachedMemberState.paused = true;
      assert.equal(evaluateLocalDecision({ config: memberCfg, state: pausedState, modelName: 'gemini-4-neon', nowMs: baseNow, isOffline: true }).code, 'MEMBER_PAUSED');
      const revokedState = structuredClone(baseOffState);
      revokedState.authRevoked = true;
      assert.equal(evaluateLocalDecision({ config: memberCfg, state: revokedState, modelName: 'gemini-4-neon', nowMs: baseNow, isOffline: true }).code, 'MEMBER_REVOKED');
      const zeroCapState = structuredClone(baseOffState);
      zeroCapState.cachedPolicy.resetReleasePolicy.freePoolAllowZeroCapMembers = false;
      zeroCapState.cachedMemberState.limits.gemini = 0;
      zeroCapState.cachedMemberState.effectiveLimits.gemini = 0;
      assert.equal(evaluateLocalDecision({ config: memberCfg, state: zeroCapState, modelName: 'gemini-4-neon', nowMs: baseNow, isOffline: true }).code, 'BUCKET_FORBIDDEN');

      // 3) Contributed free pool pendingOverflow fix with historical overshoot (basePersonal 14 > limit 10, contrib 2%, pending 0)
      const contribState = structuredClone(baseOffState);
      contribState.lastSuccessfulSyncAt = new Date(baseNow).toISOString();
      contribState.lastSyncError = null;
      contribState.cachedPoolState.thirdParty.freePool = {
        enabled: true, active: true, resetWindowActive: false, contributedActive: true, contributedRawRemainingPct: 2,
      };
      contribState.cachedMemberState.limits.thirdParty = 10;
      contribState.cachedMemberState.effectiveLimits.thirdParty = 10;
      contribState.cachedMemberState.usage.thirdParty = { usedPct: 14, personalUsedPct: 14, freePoolUsedPct: 0 };
      const decContrib = evaluateLocalDecision({ config: memberCfg, state: contribState, modelName: 'claude-opus-5.5', nowMs: baseNow, isOffline: false });
      assert.equal(decContrib.allowed, true, 'Historical overshoot must NOT eat newly contributed free pool allowance');
      assert.equal(decContrib.code, 'OK_FREE_POOL');
      assert.equal(decContrib.freePoolSource, 'contributed');
      assert.equal(decContrib.freePoolRemainingPct, 2);

      // 4) Post-reset boundary (msUntilReset <= 0, awaiting post-reset snapshot) stays active without expired notice
      const pastResetIso = new Date(baseNow - 10 * 60_000).toISOString();
      const staleSnapIso = new Date(baseNow - 20 * 60_000).toISOString();
      const freshSnapIso = new Date(baseNow - 2 * 60_000).toISOString();
      const localWinAwaiting = computeLocalResetWindow(
        { remainingPct: 0, cycleResetTime: pastResetIso, lastSnapshotAt: staleSnapIso },
        baseOffState.cachedPolicy,
        'gemini',
        baseNow
      );
      assert.equal(localWinAwaiting.awaitingPostResetRollover, true);
      assert.equal(localWinAwaiting.freePoolActive, true);
      assert.equal(localWinAwaiting.freePoolRemainingPct, 100);
      assert.equal(localWinAwaiting.noticeActive, false, 'Expired reset window must not emit countdown notice');
      const localWinRolled = computeLocalResetWindow(
        { remainingPct: 100, cycleResetTime: pastResetIso, lastSnapshotAt: freshSnapIso },
        baseOffState.cachedPolicy,
        'gemini',
        baseNow
      );
      assert.equal(localWinRolled.awaitingPostResetRollover, false);
      assert.equal(localWinRolled.freePoolActive, false);
      const workerWinAwaiting = computeWorkerResetWindow(
        { remainingFraction: 0, cycleResetTime: pastResetIso, lastSnapshotAt: staleSnapIso },
        baseOffState.cachedPolicy,
        'gemini',
        baseNow
      );
      assert.equal(workerWinAwaiting.awaitingPostResetRollover, true);
      assert.equal(workerWinAwaiting.freePoolActive, true);
      assert.equal(workerWinAwaiting.noticeActive, false);

      // 5) Clock skew compensation via serverClockOffsetMs
      const skewedState = structuredClone(baseOffState);
      skewedState.lastSuccessfulSyncAt = new Date(baseNow).toISOString();
      skewedState.lastSyncError = null;
      skewedState.cachedPoolState.gemini.cycleResetTime = new Date(baseNow + 5 * 3600_000).toISOString();
      skewedState.serverClockOffsetMs = 2 * 3600_000; // server is 2h ahead -> only 3h left until reset (inside 4h window!)
      skewedState.cachedMemberState.usage.gemini = { usedPct: 60, personalUsedPct: 60, freePoolUsedPct: 0 };
      const decSkew = evaluateLocalDecision({ config: memberCfg, state: skewedState, modelName: 'gemini-4-neon', nowMs: baseNow, isOffline: false });
      assert.equal(decSkew.allowed, true, 'Clock skew offset must align Free Pool window with server time');
      assert.equal(decSkew.code, 'OK_FREE_POOL');
      const noticesSkew = collectResetNotices({ state: skewedState, nowMs: baseNow });
      assert.equal(noticesSkew.length, 1);

      // 6) QuotaManager.syncNow concurrency safety + member AGY_CLI_NOT_FOUND handling
      const kMock = await startMockWorkerServer();
      try {
        const kFar = new Date(baseNow + 5 * 86400_000).toISOString();
        const kInit = await api(kMock.url, '/api/families/init', {
          method: 'POST',
          body: {
            familyId: 'fam_k_sync',
            mode: 'shared_pool',
            snapshot: { gemini: { weeklyRemainingFraction: 0.8, weeklyResetTime: kFar } },
          },
        });
        const kInv = await api(kMock.url, '/api/families/fam_k_sync/invites', {
          method: 'POST',
          token: kInit.data.masterToken,
          body: { geminiWeeklyLimitPct: 50, thirdPartyWeeklyLimitPct: 50, maxUses: 1 },
        });
        const kJoin = await api(kMock.url, '/api/families/fam_k_sync/join', {
          method: 'POST',
          body: { inviteCode: kInv.data.invite.code, displayName: '成员K' },
        });
        const kDir = path.join(tmpRoot, 'k-member-dir');
        fs.mkdirSync(kDir, { recursive: true });
        fs.writeFileSync(path.join(kDir, 'config.json'), JSON.stringify({
          role: 'member',
          workerUrl: kMock.url,
          familyId: 'fam_k_sync',
          memberId: kJoin.data.memberId,
          displayName: '成员K',
          token: kJoin.data.memberToken,
        }));
        const kStatePath = path.join(kDir, 'state.json');
        fs.writeFileSync(kStatePath, JSON.stringify({
          cachedPolicy: { mode: 'shared_pool' },
          transcriptCursors: {},
        }));
        const kMgr = new QuotaManager(kDir, {
          collectUsageFn: async () => {
            // Simulate Hook updating transcriptCursors while slow sync/collection is in flight
            const cur = JSON.parse(fs.readFileSync(kStatePath, 'utf8'));
            cur.transcriptCursors['conv-race'] = { lastStepIndex: 42, updatedAt: new Date().toISOString() };
            fs.writeFileSync(kStatePath, JSON.stringify(cur));
            const enoent = new Error('spawn agy.exe ENOENT');
            enoent.code = 'AGY_CLI_NOT_FOUND';
            throw enoent;
          },
        });
        const kRes = await kMgr.syncNow({ collectUsage: true });
        assert.equal(kRes.lastSyncResult.ok, true);
        assert.equal(kRes.lastSyncResult.usageCliMissing, true, 'Missing agy CLI on shared_pool member must report usageCliMissing');
        assert.equal(kRes.lastSyncResult.usageError, null, 'Missing agy CLI on shared_pool member must not trigger usageError');
        const savedAfter = JSON.parse(fs.readFileSync(kStatePath, 'utf8'));
        assert.equal(savedAfter.transcriptCursors['conv-race']?.lastStepIndex, 42, 'Concurrent state.json writes must not be overwritten by syncNow');
      } finally {
        await kMock.close();
      }
    }
    logPass('7k. Proxy transport, Free Pool vs offline timeout, contributed overflow, post-reset window, clock offset & state race');

    // 7l. Strict <=1% Conservation, Anti-Jitter Ratchet, 2-Frame Confirmation, Instant Reset Sync & Undo Rollover E2E
    const consMock = await startMockWorkerServer();
    try {
      const nowBase = Date.now();
      const rCycle1 = new Date(nowBase + 7 * 86400_000).toISOString();
      const rCycle2 = new Date(Date.parse(rCycle1) + 7 * 86400_000).toISOString();
      const rCardShift = new Date(Date.parse(rCycle2) + 15 * 60_000).toISOString();
      const checkGap = (poolG, label) => {
        const gap = Math.abs((poolG.usedPct ?? 0) - (poolG.accountedUsedPct ?? 0));
        assert.ok(gap <= 0.05, `${label}: expected gap <= 0.05%, got ${gap}% (used=${poolG.usedPct}, accounted=${poolG.accountedUsedPct})`);
      };

      const ci = await api(consMock.url, '/api/families/init', {
        method: 'POST',
        body: {
          familyId: 'fam_cons',
          displayName: '母号管理员',
          snapshot: { gemini: { weeklyRemainingFraction: 1.0, weeklyResetTime: rCycle1 } },
        },
      });
      const cMasterTok = ci.data.masterToken;
      const cMasterId = ci.data.masterMemberId;
      const cInv = await api(consMock.url, '/api/families/fam_cons/invites', {
        method: 'POST', token: cMasterTok,
        body: { geminiWeeklyLimitPct: 60, thirdPartyWeeklyLimitPct: 50, maxUses: 2 },
      });
      const cJoinA = await api(consMock.url, '/api/families/fam_cons/join', {
        method: 'POST', body: { inviteCode: cInv.data.invite.code, displayName: '藏云' },
      });
      const cTokA = cJoinA.data.memberToken;
      const cIdA = cJoinA.data.memberId;

      // 1) Exact production incident replay: 100% -> 94.602% -> 95.437% -> 94.602% -> 92.583%
      const s1 = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cTokA,
        body: {
          events: [{ turnId: 'inc-a1', bucket: 'gemini', costUnits: 5000, inputTokens: 1000, outputTokens: 200, timestamp: new Date(nowBase).toISOString() }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.94602, weeklyResetTime: rCycle1, capturedAt: new Date(nowBase + 1000).toISOString() } },
        },
      });
      assert.deepEqual(s1.data.rollovers, []);
      checkGap(s1.data.poolState.gemini, 'inc-s1');

      const s2 = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: {
          snapshot: { gemini: { weeklyRemainingFraction: 0.95437, weeklyResetTime: rCycle1, capturedAt: new Date(nowBase + 2000).toISOString() } },
        },
      });
      assert.deepEqual(s2.data.rollovers, [], 'Single-frame +0.835% bounce must NOT trigger bonus_reset');
      assert.equal(s2.data.needsVerificationSync, true);
      assert.equal(s2.data.poolState.gemini.remainingPct, 94.602, 'Low watermark must stay locked at 94.602%');
      checkGap(s2.data.poolState.gemini, 'inc-s2');

      const s3 = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: {
          snapshot: { gemini: { weeklyRemainingFraction: 0.94602, weeklyResetTime: rCycle1, capturedAt: new Date(nowBase + 3000).toISOString() } },
        },
      });
      assert.deepEqual(s3.data.rollovers, []);
      assert.equal(s3.data.needsVerificationSync, false);
      assert.equal(s3.data.anomalies.length, 0, 'Pullback to low watermark must NOT raise unattributed_drop anomaly');
      checkGap(s3.data.poolState.gemini, 'inc-s3');

      const s4 = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cTokA,
        body: {
          events: [{ turnId: 'inc-a2', bucket: 'gemini', costUnits: 2000, inputTokens: 400, outputTokens: 80, timestamp: new Date(nowBase + 3500).toISOString() }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.92583, weeklyResetTime: rCycle1, capturedAt: new Date(nowBase + 4000).toISOString() } },
        },
      });
      assert.deepEqual(s4.data.rollovers, []);
      assert.equal(s4.data.poolState.gemini.unattributedUsedPct, 0);
      assert.equal(s4.data.memberState.usage.gemini.attributedUsedPct, 7.417);
      checkGap(s4.data.poolState.gemini, 'inc-s4');

      // 2) Repeated +0.4% jitter + pullback loop with active member must NOT inflate members or erode unattributed
      const cRawJ = await consMock.storage.get('family_state_v1');
      cRawJ.pool.gemini.unattributedUsedPct = 1.0;
      cRawJ.members[cIdA].buckets.gemini.attributedUsedPct = 6.417;
      await consMock.storage.put('family_state_v1', cRawJ);
      for (let i = 0; i < 4; i++) {
        const tsJ = nowBase + 10_000 + i * 2000;
        const up = await api(consMock.url, '/api/families/fam_cons/report', {
          method: 'POST', token: cMasterTok,
          body: { snapshot: { gemini: { weeklyRemainingFraction: 0.92983, weeklyResetTime: rCycle1, capturedAt: new Date(tsJ).toISOString() } } },
        });
        assert.deepEqual(up.data.rollovers, []);
        assert.equal(up.data.poolState.gemini.unattributedUsedPct, 1.0, 'Jitter must not erode unattributedUsedPct');
        checkGap(up.data.poolState.gemini, `jitter-up-${i}`);
        const dn = await api(consMock.url, '/api/families/fam_cons/report', {
          method: 'POST', token: cTokA,
          body: {
            events: [{ turnId: `jit-ev-${i}`, bucket: 'gemini', costUnits: 500, inputTokens: 50, outputTokens: 10, timestamp: new Date(tsJ + 500).toISOString() }],
            snapshot: { gemini: { weeklyRemainingFraction: 0.92583, weeklyResetTime: rCycle1, capturedAt: new Date(tsJ + 1000).toISOString() } },
          },
        });
        assert.equal(dn.data.poolState.gemini.unattributedUsedPct, 1.0);
        checkGap(dn.data.poolState.gemini, `jitter-dn-${i}`);
      }
      const afterJit = await api(consMock.url, '/api/families/fam_cons/state', { token: cMasterTok });
      assert.equal(afterJit.data.members.find((m) => m.memberId === cIdA).usage.gemini.attributedUsedPct, 6.417);

      // 3) Confirmed 2-frame permanent small upward refund (0.946 -> 0.954 -> 0.954): no cycle wipe, scales members from 5.4% to 4.6%
      const cRawRef = await consMock.storage.get('family_state_v1');
      cRawRef.pool.gemini.remainingFraction = 0.946;
      cRawRef.pool.gemini.cycleLowestRemainingFraction = 0.946;
      cRawRef.pool.gemini.unattributedUsedPct = 0;
      cRawRef.pool.gemini.pendingUpward = null;
      cRawRef.pool.gemini.lastSnapshotCapturedAt = new Date(nowBase + 20_000).toISOString();
      cRawRef.members[cIdA].buckets.gemini.attributedUsedPct = 4.05;
      cRawRef.members[cMasterId].buckets.gemini.attributedUsedPct = 1.35;
      await consMock.storage.put('family_state_v1', cRawRef);
      const ref1 = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.954, weeklyResetTime: rCycle1, capturedAt: new Date(nowBase + 21_000).toISOString() } } },
      });
      assert.deepEqual(ref1.data.rollovers, []);
      assert.equal(ref1.data.needsVerificationSync, true);
      const ref2 = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.954, weeklyResetTime: rCycle1, capturedAt: new Date(nowBase + 22_000).toISOString() } } },
      });
      assert.deepEqual(ref2.data.rollovers, [], 'Confirmed +0.8% refund must NOT wipe cycle');
      assert.equal(ref2.data.poolState.gemini.remainingPct, 95.4);
      assert.equal(ref2.data.poolState.gemini.accountedUsedPct, 4.6);
      checkGap(ref2.data.poolState.gemini, 'confirmed-small-refund');
      assert.ok(ref2.data.members.find((m) => m.memberId === cIdA).usage.gemini.attributedUsedPct > 3.4);

      // 4) Natural reset with post-reset events + 0.978 snapshot -> attributes 2.2%; reset-card shift + 0.94 -> 6% unattributed
      const natRep = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cTokA,
        body: {
          events: [{ turnId: 'nat-post-1', bucket: 'gemini', costUnits: 5000, inputTokens: 1000, outputTokens: 200, timestamp: new Date(Date.parse(rCycle1) + 2000).toISOString() }],
          snapshot: { gemini: { weeklyRemainingFraction: 0.978, weeklyResetTime: rCycle2, capturedAt: new Date(Date.parse(rCycle1) + 5000).toISOString() } },
        },
      });
      assert.deepEqual(natRep.data.rollovers, ['gemini']);
      assert.equal(natRep.data.rolloverDetails[0].reason, 'scheduled_reset');
      assert.equal(natRep.data.poolState.gemini.cycleStartRemainingPct, 100);
      assert.equal(natRep.data.memberState.usage.gemini.attributedUsedPct, 2.2);
      assert.equal(natRep.data.poolState.gemini.unattributedUsedPct, 0);
      assert.equal(natRep.data.poolState.gemini.calibrationGapPct, 0);

      const cardRep = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: {
          snapshot: { gemini: { weeklyRemainingFraction: 0.94, weeklyResetTime: rCardShift, capturedAt: new Date(Date.parse(rCycle1) + 60_000).toISOString() } },
        },
      });
      assert.deepEqual(cardRep.data.rollovers, ['gemini']);
      assert.equal(cardRep.data.rolloverDetails[0].reason, 'bonus_reset');
      assert.equal(cardRep.data.members.find((m) => m.memberId === cIdA).usage.gemini.attributedUsedPct, 0);
      assert.equal(cardRep.data.poolState.gemini.unattributedUsedPct, 6);
      assert.equal(cardRep.data.poolState.gemini.calibrationGapPct, 0);

      // 5) Over-recorded member inflation self-heal (12% recorded vs 8% actual -> scaled down to 8%)
      const cRawInf = await consMock.storage.get('family_state_v1');
      cRawInf.pool.gemini.remainingFraction = 0.92;
      cRawInf.pool.gemini.cycleLowestRemainingFraction = 0.92;
      cRawInf.pool.gemini.unattributedUsedPct = 0;
      cRawInf.members[cIdA].buckets.gemini.attributedUsedPct = 9;
      cRawInf.members[cMasterId].buckets.gemini.attributedUsedPct = 3;
      await consMock.storage.put('family_state_v1', cRawInf);
      const healInf = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.92, weeklyResetTime: rCardShift } } },
      });
      assert.equal(healInf.data.poolState.gemini.accountedUsedPct, 8);
      assert.equal(healInf.data.members.find((m) => m.memberId === cIdA).usage.gemini.attributedUsedPct, 6);
      assert.equal(healInf.data.members.find((m) => m.memberId === cMasterId).usage.gemini.attributedUsedPct, 2);
      checkGap(healInf.data.poolState.gemini, 'inflation-heal');

      // 6) Single-frame +3% jump (0.90 -> 0.93) holds pendingUpward; pullback cancels; 2 consecutive 0.93 confirm bonus_reset
      const cRawJ3 = await consMock.storage.get('family_state_v1');
      cRawJ3.pool.gemini.remainingFraction = 0.90;
      cRawJ3.pool.gemini.cycleLowestRemainingFraction = 0.90;
      cRawJ3.pool.gemini.unattributedUsedPct = 2;
      await consMock.storage.put('family_state_v1', cRawJ3);
      const j3a = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.93, weeklyResetTime: rCardShift } } },
      });
      assert.deepEqual(j3a.data.rollovers, []);
      assert.equal(j3a.data.needsVerificationSync, true);
      const j3Back = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.90, weeklyResetTime: rCardShift } } },
      });
      assert.deepEqual(j3Back.data.rollovers, []);
      assert.equal(j3Back.data.needsVerificationSync, false);
      const j3c1 = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.93, weeklyResetTime: rCardShift } } },
      });
      assert.deepEqual(j3c1.data.rollovers, []);
      assert.equal(j3c1.data.needsVerificationSync, true);
      const j3c2 = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cMasterTok,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.93, weeklyResetTime: rCardShift } } },
      });
      assert.deepEqual(j3c2.data.rollovers, ['gemini']);
      assert.equal(j3c2.data.poolState.gemini.unattributedUsedPct, 7);
      assert.equal(j3c2.data.poolState.gemini.calibrationGapPct, 0);

      // 7) Pool-level cross-member stale snapshot guard (30s older capture from another member is ignored)
      const latestCapMs = Date.parse(rCardShift) - 100_000;
      const cRawSt = await consMock.storage.get('family_state_v1');
      cRawSt.pool.gemini.lastSnapshotCapturedAt = new Date(latestCapMs).toISOString();
      cRawSt.pool.gemini.remainingFraction = 0.93;
      cRawSt.pool.gemini.cycleLowestRemainingFraction = 0.93;
      cRawSt.members[cIdA].buckets.gemini.lastSnapshotCapturedAt = null;
      await consMock.storage.put('family_state_v1', cRawSt);
      const staleCross = await api(consMock.url, '/api/families/fam_cons/report', {
        method: 'POST', token: cTokA,
        body: { snapshot: { gemini: { weeklyRemainingFraction: 0.80, weeklyResetTime: rCardShift, capturedAt: new Date(latestCapMs - 30_000).toISOString() } } },
      });
      assert.equal(staleCross.data.poolState.gemini.remainingPct, 93, 'Cross-member stale snapshot must be ignored');

      // 8) Master POST /rollover/undo E2E on exact production dirty state
      const cRawUndo = await consMock.storage.get('family_state_v1');
      const undoTime = new Date(nowBase + 90_000).toISOString();
      cRawUndo.pool.gemini.remainingFraction = 0.92583;
      cRawUndo.pool.gemini.cycleLowestRemainingFraction = 0.92583;
      cRawUndo.pool.gemini.cycleStartRemainingFraction = 0.95436907;
      cRawUndo.pool.gemini.cycleResetTime = rCycle1;
      cRawUndo.pool.gemini.unattributedUsedPct = 0.064;
      cRawUndo.members[cMasterId].buckets.gemini.attributedUsedPct = 0.132;
      cRawUndo.members[cIdA].buckets.gemini.attributedUsedPct = 2.695;
      cRawUndo.history.unshift({
        id: 'hist_prod_err',
        bucket: 'gemini',
        reason: 'bonus_reset',
        endedAt: undoTime,
        previousCycleResetTime: rCycle1,
        previousRemainingFraction: 0.94601953,
        newCycleResetTime: rCycle1,
        newRemainingFraction: 0.95436907,
        unattributedUsedPct: 0,
        members: [
          { memberId: cMasterId, displayName: '母号管理员', role: 'master', attributedUsedPct: 1.854, arbitratedUsedPct: 0.53, freePoolUsedPct: 0, contributedToFreePoolPct: 0, giftedOutPct: 0, giftedInPct: 0, tokens: { input: 100, cacheRead: 200, output: 30, totalCostUnits: 330, turns: 1 } },
          { memberId: cIdA, displayName: '藏云', role: 'member', attributedUsedPct: 3.985, arbitratedUsedPct: 0, freePoolUsedPct: 0, contributedToFreePoolPct: 0, giftedOutPct: 0, giftedInPct: 0, tokens: { input: 500, cacheRead: 600, output: 70, totalCostUnits: 1170, turns: 2 } },
        ],
      });
      cRawUndo.anomalies.unshift({
        id: 'anom_prod_err',
        type: 'unattributed_drop',
        bucket: 'gemini',
        dropPct: 0.835,
        timestamp: new Date(Date.parse(undoTime) + 1000).toISOString(),
      });
      await consMock.storage.put('family_state_v1', cRawUndo);

      const undoMember = await api(consMock.url, '/api/families/fam_cons/rollover/undo', {
        method: 'POST', token: cTokA, body: { bucket: 'gemini' },
      });
      assert.equal(undoMember.status, 403);
      assert.equal(undoMember.data.code, 'MASTER_ONLY');

      const undoMaster = await api(consMock.url, '/api/families/fam_cons/rollover/undo', {
        method: 'POST', token: cMasterTok, body: { bucket: 'gemini', rescaleToActual: true },
      });
      assert.equal(undoMaster.status, 200);
      assert.equal(undoMaster.data.state.poolState.gemini.cycleStartRemainingPct, 100);
      assert.equal(undoMaster.data.undo.actualUsedPct, 7.417);
      assert.equal(undoMaster.data.undo.afterMembersSum, 7.417);
      assert.equal(undoMaster.data.undo.unattributedUsedPct, 0);
      assert.equal(undoMaster.data.state.poolState.gemini.calibrationGapPct, 0);
      assert.ok(undoMaster.data.state.anomalies.find((a) => a.id === 'anom_prod_err')?.resolvedAt);

      const undoAgain = await api(consMock.url, '/api/families/fam_cons/rollover/undo', {
        method: 'POST', token: cMasterTok, body: { bucket: 'gemini' },
      });
      assert.equal(undoAgain.status, 400);
      assert.equal(undoAgain.data.code, 'NO_UNDOABLE_ROLLOVER');

      // 9) PreInvocation forces immediate sync when locally cached as blocked (within 30s TTL)
      const cRawUnblk = await consMock.storage.get('family_state_v1');
      cRawUnblk.members[cIdA].buckets.gemini.attributedUsedPct = 0;
      await consMock.storage.put('family_state_v1', cRawUnblk);
      const blkDir = path.join(tmpRoot, 'blk-unblock-dir');
      fs.mkdirSync(blkDir, { recursive: true });
      fs.writeFileSync(path.join(blkDir, 'config.json'), JSON.stringify({
        role: 'member', workerUrl: consMock.url, familyId: 'fam_cons', memberId: cIdA, displayName: '藏云', token: cTokA,
      }));
      fs.writeFileSync(path.join(blkDir, 'state.json'), JSON.stringify({
        lastSuccessfulSyncAt: new Date().toISOString(),
        cachedPolicy: { mode: 'shared_pool', offlinePolicy: { mode: 'grace_strict', graceMinutes: 10 } },
        cachedMemberState: {
          memberId: cIdA, displayName: '藏云', role: 'member', paused: false,
          limits: { gemini: 60, thirdParty: 50 },
          blockedBuckets: ['gemini'],
          usage: { gemini: { usedPct: 60, personalUsedPct: 60, attributedUsedPct: 60 } },
        },
        cachedDecision: { allowed: false, code: 'MEMBER_LIMIT_EXCEEDED', reason: 'stale block' },
      }));
      const unblkHook = await runHook('PreInvocation', { conversationId: 'conv-unblk', invocationNum: 0, modelName: 'gemini-4-neon' }, blkDir);
      assert.deepEqual(unblkHook.parsed, {}, 'Blocked member must force immediate sync even within 30s TTL and unblock');
      const unblkState = JSON.parse(fs.readFileSync(path.join(blkDir, 'state.json'), 'utf8'));
      assert.equal(unblkState.cachedDecision.allowed, true);
    } finally {
      await consMock.close();
    }
    logPass('7l. Strict <=1% conservation, anti-jitter ratchet, 2-frame confirmation, instant reset sync & undo rollover E2E');

    // 8. Syntax check Cloudflare Worker entrypoint via node --check
    for (const rel of ['cloudflare-worker/src/attribution.js', 'cloudflare-worker/src/core.js', 'cloudflare-worker/src/familyDO.js', 'cloudflare-worker/src/index.js']) {
      execFileSync(process.execPath, ['--check', path.join(PLUGIN_ROOT, rel)]);
    }
    logPass('8. Cloudflare Worker ESM syntax check passed');

    console.log('\nALL VERIFICATION CHECKS PASSED!');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nVERIFICATION FAILED:', err);
  process.exit(1);
});
