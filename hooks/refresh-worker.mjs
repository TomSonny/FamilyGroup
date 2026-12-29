import fs from 'node:fs';
import {
  appendHookLog,
  getCurrentPluginVersion,
  getPaths,
  loadConfig,
  loadState,
  pruneOutboxByTurnIds,
  readOutbox,
  resolveDataDir,
  saveState,
} from '../src/config.mjs';
import { applyServerStateSnapshot } from '../src/manager.mjs';
import { evaluateLocalDecision } from '../src/policyEngine.mjs';
import { createSyncClient, SyncHttpError } from '../src/syncClient.mjs';
import { collectAgyUsage } from '../src/usageCollector.mjs';

function subtractConfirmedPending(state, events, confirmedSet) {
  for (const evt of events) {
    if (!evt?.turnId || !confirmedSet.has(evt.turnId)) continue;
    const b = evt.bucket === 'thirdParty' ? 'thirdParty' : 'gemini';
    const cur = state.localOfflinePending[b];
    cur.costUnits = Math.max(0, (cur.costUnits || 0) - (Number(evt.costUnits) || 0));
    cur.tokens = Math.max(0, (cur.tokens || 0) - (Number(evt.inputTokens || 0) + Number(evt.outputTokens || 0)));
  }
}

async function run() {
  const dataDir = resolveDataDir();
  const { refreshLockFile } = getPaths(dataDir);
  const config = loadConfig(dataDir);
  if (config.role === 'unconfigured' || !config.workerUrl || !config.token) {
    return;
  }

  const state = loadState(dataDir);
  let snapshot = null;
  try {
    snapshot = await collectAgyUsage({ timeoutMs: 22000 });
    state.usageSnapshot = snapshot;
    state.lastUsageSnapshotAt = snapshot.capturedAt;
  } catch (err) {
    appendHookLog(dataDir, `refresh-worker agy usage error: ${err?.message || String(err)}`);
  }

  const outbox = readOutbox(dataDir, 200);
  const client = createSyncClient(config);
  state.lastSyncAttemptAt = new Date().toISOString();

  try {
    if (outbox.length > 0 || snapshot) {
      const rep = await client.report({
        events: outbox,
        snapshot,
        fromHook: true,
        clientVersion: getCurrentPluginVersion(),
      }, 6000);

      const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
      if (confirmed.size > 0) {
        pruneOutboxByTurnIds(dataDir, confirmed);
        subtractConfirmedPending(state, outbox, confirmed);
      }
      if (readOutbox(dataDir, 1).length === 0) {
        state.localOfflinePending = {
          gemini: { costUnits: 0, tokens: 0 },
          thirdParty: { costUnits: 0, tokens: 0 },
        };
      }
      applyServerStateSnapshot(state, rep);
      if (config.role === 'master') {
        const full = await client.getState(5000);
        applyServerStateSnapshot(state, full);
      }
      state.cachedDecision = evaluateLocalDecision({
        config,
        state,
        nowMs: Date.now(),
        isOffline: false,
        pluginVersion: getCurrentPluginVersion(),
      });
      saveState(dataDir, state);
      appendHookLog(dataDir, `refresh-worker synced (events=${outbox.length}, snapshot=${Boolean(snapshot)})`);
    } else {
      const full = await client.getState(5000);
      applyServerStateSnapshot(state, full);
      state.cachedDecision = evaluateLocalDecision({
        config,
        state,
        nowMs: Date.now(),
        isOffline: false,
        pluginVersion: getCurrentPluginVersion(),
      });
      saveState(dataDir, state);
      appendHookLog(dataDir, 'refresh-worker pulled state');
    }
  } catch (err) {
    state.lastSyncError = err?.message || String(err);
    if (err instanceof SyncHttpError && err.authError) {
      state.authRevoked = true;
    }
    saveState(dataDir, state);
    appendHookLog(dataDir, `refresh-worker sync error: ${state.lastSyncError}`);
  } finally {
    try {
      if (fs.existsSync(refreshLockFile)) {
        fs.writeFileSync(refreshLockFile, String(Date.now()), 'utf8');
      }
    } catch {
      // ignore
    }
  }
}

run().catch(() => {});
