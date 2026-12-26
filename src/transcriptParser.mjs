import fs from 'node:fs';

export function resolveModelBucketStrict(modelName) {
  if (!modelName) return 'unknown';
  const s = String(modelName).trim().toLowerCase();
  if (!s) return 'unknown';
  if (/(claude|opus|sonnet|haiku|gpt|o1|o3|o4|3p|third[_-]?party|anthropic|openai|codex)/.test(s)) {
    return 'thirdParty';
  }
  if (/(gemini|neon|carbon|helium|hydrogen|orchestrator|flash|pro|ultra)/.test(s)) {
    return 'gemini';
  }
  return 'unknown';
}

export function classifyModelBucket(modelName) {
  return resolveModelBucketStrict(modelName) === 'thirdParty' ? 'thirdParty' : 'gemini';
}

export function readLatestTranscriptModel(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  let fd;
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size <= 0) return '';
    const readSize = Math.min(stat.size, 32768);
    const buf = Buffer.alloc(readSize);
    fd = fs.openSync(transcriptPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (obj?.model && resolveModelBucketStrict(obj.model) !== 'unknown') {
        return String(obj.model);
      }
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function getModelTierWeight(modelName) {
  if (!modelName) return 1.0;
  const s = String(modelName).toLowerCase();
  if (/(neon|carbon|opus|o1|o3|ultra|pro-high)/.test(s)) return 1.5;
  if (/(hydrogen|flash|haiku|mini|lite)/.test(s)) return 0.5;
  return 1.0;
}

export function computeCostUnits({ model, inputTokens = 0, cacheReadTokens = 0, outputTokens = 0 }) {
  const inp = Math.max(0, Number(inputTokens) || 0);
  const cache = Math.max(0, Number(cacheReadTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const uncachedInput = Math.max(0, inp >= cache ? inp - cache : inp);
  const base = uncachedInput * 1 + cache * 0.1 + out * 4;
  return Math.round(base * getModelTierWeight(model));
}

export function pruneCursors(cursors, maxAgeDays = 7) {
  if (!cursors || typeof cursors !== 'object') return {};
  const cutoff = Date.now() - maxAgeDays * 86400_000;
  const out = {};
  for (const [k, v] of Object.entries(cursors)) {
    const ts = v?.updatedAt ? Date.parse(v.updatedAt) : 0;
    if (Number.isFinite(ts) && ts >= cutoff) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Extract new weighted turn token events from transcript.jsonl after the saved cursor.
 * Respects `initialNumSteps` (when no cursor exists) and `minTimestampMs` so historical
 * pre-join conversation steps are never imported.
 * Returns { events, nextCursor, deltaByBucket }.
 */
export function extractNewTranscriptEvents({
  transcriptPath,
  conversationId,
  modelFallback,
  cursor,
  minTimestampMs,
  initialNumSteps,
}) {
  const deltaByBucket = {
    gemini: { costUnits: 0, tokens: 0 },
    thirdParty: { costUnits: 0, tokens: 0 },
  };
  if (!transcriptPath || !conversationId || !fs.existsSync(transcriptPath)) {
    return { events: [], nextCursor: cursor || null, deltaByBucket };
  }

  let lastSeenStep = -1;
  if (typeof cursor?.lastStepIndex === 'number') {
    lastSeenStep = cursor.lastStepIndex;
  } else if (typeof initialNumSteps === 'number' && Number.isFinite(initialNumSteps) && initialNumSteps > 0) {
    lastSeenStep = initialNumSteps - 1;
  }
  let content;
  try {
    content = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return { events: [], nextCursor: cursor || null, deltaByBucket };
  }

  let maxStepIndex = lastSeenStep;
  const byBucket = new Map();

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const stepIndex = Number(obj.step_index);
    if (!Number.isFinite(stepIndex) || stepIndex <= lastSeenStep) continue;

    if (Number.isFinite(minTimestampMs) && minTimestampMs > 0 && obj.created_at) {
      const createdMs = Date.parse(obj.created_at);
      if (Number.isFinite(createdMs) && createdMs < minTimestampMs - 5000) {
        if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;
        continue;
      }
    }

    const inputTokens = Number(obj.input_tokens ?? obj.usage?.input_tokens ?? 0);
    const cacheReadTokens = Number(obj.cache_read_tokens ?? obj.usage?.cache_read_tokens ?? 0);
    const outputTokens = Number(obj.output_tokens ?? obj.usage?.output_tokens ?? 0);
    const hasTokens = inputTokens > 0 || cacheReadTokens > 0 || outputTokens > 0;
    if (!hasTokens) {
      if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;
      continue;
    }

    const model = obj.model || modelFallback || '';
    const bucket = classifyModelBucket(model);
    const costUnits = computeCostUnits({ model, inputTokens, cacheReadTokens, outputTokens });
    const prev = byBucket.get(bucket) || {
      bucket,
      model,
      maxStep: stepIndex,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      costUnits: 0,
      timestamp: obj.created_at || new Date().toISOString(),
    };
    prev.inputTokens += inputTokens;
    prev.cacheReadTokens += cacheReadTokens;
    prev.outputTokens += outputTokens;
    prev.costUnits += costUnits;
    if (stepIndex > prev.maxStep) prev.maxStep = stepIndex;
    if (model) prev.model = model;
    if (obj.created_at) prev.timestamp = obj.created_at;
    byBucket.set(bucket, prev);

    if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;
  }

  const events = [];
  for (const agg of byBucket.values()) {
    if (agg.costUnits <= 0 && agg.inputTokens <= 0 && agg.outputTokens <= 0) continue;
    const evt = {
      turnId: `${conversationId}:${agg.bucket}:${agg.maxStep}`,
      bucket: agg.bucket,
      model: agg.model,
      inputTokens: agg.inputTokens,
      cacheReadTokens: agg.cacheReadTokens,
      outputTokens: agg.outputTokens,
      costUnits: agg.costUnits,
      timestamp: agg.timestamp,
    };
    events.push(evt);
    deltaByBucket[agg.bucket].costUnits += agg.costUnits;
    deltaByBucket[agg.bucket].tokens += agg.inputTokens + agg.outputTokens;
  }

  const nextCursor = maxStepIndex > lastSeenStep
    ? { lastStepIndex: maxStepIndex, updatedAt: new Date().toISOString() }
    : cursor || { lastStepIndex: maxStepIndex, updatedAt: new Date().toISOString() };

  return { events, nextCursor, deltaByBucket };
}
