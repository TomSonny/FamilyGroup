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

  let snapshot = null;
  try {
    snapshot = await collectAgyUsage({ timeoutMs: 22000 });
  } catch (err) {
    appendHookLog(dataDir, `refresh-worker agy usage error: ${err?.message || String(err)}`);
  }

  const outbox = readOutbox(dataDir, 200);
  const client = createSyncClient(config);
  const attemptAt = new Date().toISOString();

  try {
    if (outbox.length > 0 || snapshot) {
      const rep = await client.report({
        events: outbox,
        snapshot,
        fromHook: true,
        clientVersion: getCurrentPluginVersion(),
      }, 10000, { retries: 1 });

      const full = config.role === 'master'
        ? await client.getState(8000, { retries: 1 })
        : null;

      const latestState = loadState(dataDir);
      latestState.lastSyncAttemptAt = attemptAt;
      if (snapshot) {
        latestState.usageSnapshot = snapshot;
        latestState.lastUsageSnapshotAt = snapshot.capturedAt;
      }
      const confirmed = new Set([...(rep.acceptedTurnIds || []), ...(rep.duplicateTurnIds || [])]);
      if (confirmed.size > 0) {
        pruneOutboxByTurnIds(dataDir, confirmed);
        subtractConfirmedPending(latestState, outbox, confirmed);
      }
      if (readOutbox(dataDir, 1).length === 0) {
        latestState.localOfflinePending = {
          gemini: { costUnits: 0, tokens: 0 },
          thirdParty: { costUnits: 0, tokens: 0 },
        };
      }
      applyServerStateSnapshot(latestState, rep);
      if (full) {
        applyServerStateSnapshot(latestState, full);
      }
      latestState.cachedDecision = evaluateLocalDecision({
        config,
        state: latestState,
        nowMs: Date.now(),
        isOffline: false,
        pluginVersion: getCurrentPluginVersion(),
      });
      saveState(dataDir, latestState);
      appendHookLog(dataDir, `refresh-worker synced (events=${outbox.length}, snapshot=${Boolean(snapshot)})`);
    } else {
      const full = await client.getState(8000, { retries: 1 });
      const latestState = loadState(dataDir);
      latestState.lastSyncAttemptAt = attemptAt;
      if (snapshot) {
        latestState.usageSnapshot = snapshot;
        latestState.lastUsageSnapshotAt = snapshot.capturedAt;
      }
      applyServerStateSnapshot(latestState, full);
      latestState.cachedDecision = evaluateLocalDecision({
        config,
        state: latestState,
        nowMs: Date.now(),
        isOffline: false,
        pluginVersion: getCurrentPluginVersion(),
      });
      saveState(dataDir, latestState);
      appendHookLog(dataDir, 'refresh-worker pulled state');
    }
  } catch (err) {
    const latestState = loadState(dataDir);
    latestState.lastSyncAttemptAt = attemptAt;
    if (snapshot) {
      latestState.usageSnapshot = snapshot;
      latestState.lastUsageSnapshotAt = snapshot.capturedAt;
    }
    latestState.lastSyncError = err?.message || String(err);
    if (err instanceof SyncHttpError && err.authError) {
      latestState.authRevoked = true;
    }
    saveState(dataDir, latestState);
    appendHookLog(dataDir, `refresh-worker sync error: ${latestState.lastSyncError}`);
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
