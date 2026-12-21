// Multi-harness Activity stats aggregation.
//
// Claude maintains ~/.claude/stats-cache.json itself, whereas Codex and
// Antigravity only write per-session JSONL transcripts. This module extracts
// daily activity (messages, tool calls, sessions, tokens) and per-model token
// totals from Codex and Antigravity transcripts — cached per file by
// (mtimeMs, size) so repeat Activity loads only scan changed files — and
// merges them with Claude's stats cache into one unified Activity payload.

const fs = require('fs');
const path = require('path');
const { scanLines } = require('./jsonl-scan');
const codexHarness = require('./harnesses/codex');
const agyHarness = require('./harnesses/agy');

const CACHE_VERSION = 1;
const CODEX_INJECTED_RE = /^\s*<[a-z_]+>/;

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

/**
 * Format an ISO timestamp (or Date/ms) as a local calendar date `YYYY-MM-DD`,
 * matching Claude's stats-cache.json day bucketing.
 */
function toLocalDateKey(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function codexMessageText(payload) {
  const content = payload?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(c => c && ['text', 'input_text', 'output_text'].includes(c.type) && typeof c.text === 'string')
    .map(c => c.text)
    .join('\n');
}

function ensureDailyBucket(daily, date) {
  let bucket = daily[date];
  if (!bucket) {
    bucket = { messageCount: 0, toolCallCount: 0, tokensByModel: {} };
    daily[date] = bucket;
  }
  return bucket;
}

function addTokens(daily, modelUsage, date, model, { inputTokens = 0, outputTokens = 0, cacheReadInputTokens = 0, cacheCreationInputTokens = 0, totalTokens = 0 }) {
  const total = totalTokens > 0
    ? totalTokens
    : inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens;
  if (total <= 0 && inputTokens <= 0 && outputTokens <= 0) return;

  const modelKey = model || 'unknown';
  if (date && total > 0) {
    const bucket = ensureDailyBucket(daily, date);
    bucket.tokensByModel[modelKey] = (bucket.tokensByModel[modelKey] || 0) + total;
  }

  let mu = modelUsage[modelKey];
  if (!mu) {
    mu = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    modelUsage[modelKey] = mu;
  }
  mu.inputTokens += inputTokens;
  mu.outputTokens += outputTokens;
  mu.cacheReadInputTokens += cacheReadInputTokens;
  mu.cacheCreationInputTokens += cacheCreationInputTokens;
}

/**
 * Extract daily messages, tool calls, and token totals from one Codex rollout.
 * Uses deltas of cumulative `total_token_usage` to avoid double-counting
 * duplicate `token_count` events emitted by older Codex versions.
 */
function parseCodexTranscriptStats(filePath) {
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const fallbackDate = toLocalDateKey(stat.mtime);
  let isSubagent = false;
  let startDate = null;
  let lastDate = null;
  let totalMessages = 0;
  let currentModel = 'codex';
  let prevTotal = null;
  const daily = {};
  const modelUsage = {};

  const recordDate = (d) => {
    if (!d) return;
    if (!startDate || d < startDate) startDate = d;
    if (!lastDate || d > lastDate) lastDate = d;
  };

  const onLine = (line) => {
    if (!line) return;
    let entry;
    try { entry = JSON.parse(line); } catch { return; }

    if (entry.type === 'session_meta') {
      const payload = entry.payload || {};
      if (codexHarness.isSubagentMeta(payload)) {
        isSubagent = true;
        return false; // stop scanning
      }
      recordDate(toLocalDateKey(payload.timestamp || entry.timestamp));
      return;
    }

    if (entry.type === 'turn_context') {
      if (typeof entry.payload?.model === 'string' && entry.payload.model.trim()) {
        currentModel = entry.payload.model.trim();
      }
      return;
    }

    if (entry.type === 'token_usage_record') {
      if (typeof entry.payload?.model === 'string' && entry.payload.model.trim()) {
        currentModel = entry.payload.model.trim();
      }
      return;
    }

    const date = toLocalDateKey(entry.timestamp) || lastDate || startDate || fallbackDate;

    if (entry.type === 'response_item') {
      const payload = entry.payload;
      if (!payload) return;

      if (payload.type === 'message') {
        const text = codexMessageText(payload).trim();
        if (!text) return;
        if (payload.role === 'user' && CODEX_INJECTED_RE.test(text)) return;
        if (payload.role === 'user' || payload.role === 'assistant') {
          recordDate(date);
          ensureDailyBucket(daily, date).messageCount += 1;
          totalMessages += 1;
        }
        return;
      }

      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        recordDate(date);
        ensureDailyBucket(daily, date).toolCallCount += 1;
        return;
      }
      return;
    }

    if (entry.type === 'event_msg' && entry.payload?.type === 'token_count') {
      const info = entry.payload.info;
      const tot = info?.total_token_usage;
      if (!tot || typeof tot !== 'object') return;

      const curInput = Number(tot.input_tokens) || 0;
      const curCached = Number(tot.cached_input_tokens) || 0;
      const curCacheWrite = Number(tot.cache_write_input_tokens) || 0;
      const curOutput = Number(tot.output_tokens) || 0;
      const curTotal = Number(tot.total_tokens) || (curInput + curOutput);

      let dInput = 0;
      let dCached = 0;
      let dCacheWrite = 0;
      let dOutput = 0;
      let dTotal = 0;

      if (!prevTotal) {
        dInput = curInput;
        dCached = curCached;
        dCacheWrite = curCacheWrite;
        dOutput = curOutput;
        dTotal = curTotal;
      } else if (curTotal === prevTotal.total && curInput === prevTotal.input && curOutput === prevTotal.output) {
        // Exact duplicate token_count event — ignore.
        return;
      } else if (curTotal >= prevTotal.total) {
        dInput = Math.max(0, curInput - prevTotal.input);
        dCached = Math.max(0, curCached - prevTotal.cached);
        dCacheWrite = Math.max(0, curCacheWrite - prevTotal.cacheWrite);
        dOutput = Math.max(0, curOutput - prevTotal.output);
        dTotal = Math.max(0, curTotal - prevTotal.total);
      } else {
        // Counter reset mid-file (e.g., compaction/resume): fall back to last_token_usage.
        const last = info.last_token_usage;
        if (last && typeof last === 'object') {
          dInput = Number(last.input_tokens) || 0;
          dCached = Number(last.cached_input_tokens) || 0;
          dCacheWrite = Number(last.cache_write_input_tokens) || 0;
          dOutput = Number(last.output_tokens) || 0;
          dTotal = Number(last.total_tokens) || (dInput + dOutput);
        }
      }

      prevTotal = {
        input: curInput,
        cached: curCached,
        cacheWrite: curCacheWrite,
        output: curOutput,
        total: curTotal,
      };

      if (dTotal > 0 || dInput > 0 || dOutput > 0) {
        recordDate(date);
        // Codex input_tokens includes cached_input_tokens; separate uncached
        // input so modelUsage.inputTokens matches Claude's convention.
        const uncachedInput = Math.max(0, dInput - dCached);
        addTokens(daily, modelUsage, date, currentModel, {
          inputTokens: uncachedInput,
          outputTokens: dOutput,
          cacheReadInputTokens: dCached,
          cacheCreationInputTokens: dCacheWrite,
          totalTokens: dTotal,
        });
      }
    }
  };

  const scan = scanLines(filePath, 0, onLine, stat.size);
  if (scan.tail && !scan.stopped) onLine(scan.tail);

  if (isSubagent || totalMessages < 1) {
    return { hasSession: false };
  }

  return {
    hasSession: true,
    startDate: startDate || fallbackDate,
    lastDate: lastDate || startDate || fallbackDate,
    totalMessages,
    daily,
    modelUsage,
  };
}

/**
 * Extract daily messages, tool calls, and token totals from one Antigravity
 * transcript.jsonl.
 */
function parseAgyTranscriptStats(filePath, { isSubagent = false, fallbackTimestamp = null } = {}) {
  if (isSubagent) return { hasSession: false };

  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const fallbackDate = toLocalDateKey(fallbackTimestamp) || toLocalDateKey(stat.mtime);
  let startDate = null;
  let lastDate = null;
  let totalMessages = 0;
  const daily = {};
  const modelUsage = {};

  const recordDate = (d) => {
    if (!d) return;
    if (!startDate || d < startDate) startDate = d;
    if (!lastDate || d > lastDate) lastDate = d;
  };

  const onLine = (line) => {
    if (!line) return;
    let entry;
    try { entry = JSON.parse(line); } catch { return; }

    const date = toLocalDateKey(entry.created_at) || lastDate || startDate || fallbackDate;

    if (entry.type === 'USER_INPUT') {
      const text = agyHarness.extractUserRequest(entry.content);
      if (!text) return;
      recordDate(date);
      ensureDailyBucket(daily, date).messageCount += 1;
      totalMessages += 1;
      return;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      const hasText = typeof entry.content === 'string' && entry.content.trim().length > 0;
      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls.length : 0;
      if (hasText || toolCalls > 0) {
        recordDate(date);
        const bucket = ensureDailyBucket(daily, date);
        bucket.messageCount += 1;
        if (toolCalls > 0) bucket.toolCallCount += toolCalls;
        totalMessages += 1;
      }

      const inputTokens = Number(entry.input_tokens) || 0;
      const cacheReadInputTokens = Number(entry.cache_read_tokens) || 0;
      const outputTokens = Number(entry.output_tokens) || 0;
      const totalTokens = inputTokens + cacheReadInputTokens + outputTokens;
      if (totalTokens > 0) {
        recordDate(date);
        const model = (typeof entry.model === 'string' && entry.model.trim())
          ? entry.model.trim()
          : 'antigravity';
        addTokens(daily, modelUsage, date, model, {
          inputTokens,
          outputTokens,
          cacheReadInputTokens,
          cacheCreationInputTokens: 0,
          totalTokens,
        });
      }
    }
  };

  const scan = scanLines(filePath, 0, onLine, stat.size);
  if (scan.tail && !scan.stopped) onLine(scan.tail);

  if (totalMessages < 1) {
    return { hasSession: false };
  }

  return {
    hasSession: true,
    startDate: startDate || fallbackDate,
    lastDate: lastDate || startDate || fallbackDate,
    totalMessages,
    daily,
    modelUsage,
  };
}

// --- Persistent per-file cache ---

const memoryCaches = new Map();

function loadCache(cachePath) {
  if (!cachePath) return { version: CACHE_VERSION, files: {} };
  if (memoryCaches.has(cachePath)) return memoryCaches.get(cachePath);
  let loaded = { version: CACHE_VERSION, files: {} };
  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (parsed && parsed.version === CACHE_VERSION && parsed.files && typeof parsed.files === 'object') {
        loaded = parsed;
      }
    }
  } catch {}
  memoryCaches.set(cachePath, loaded);
  return loaded;
}

function saveCache(cachePath, cache) {
  if (!cachePath) return;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(cache));
    fs.renameSync(tmpPath, cachePath);
  } catch {}
}

function aggregateParsedFiles(id, label, parsedList) {
  const dailyMap = new Map();
  const dailyTokensMap = new Map();
  const modelUsage = {};
  let totalSessions = 0;
  let totalMessages = 0;
  let lastDate = null;

  for (const item of parsedList) {
    if (!item || !item.hasSession) continue;
    totalSessions += 1;
    totalMessages += item.totalMessages || 0;
    if (item.lastDate && (!lastDate || item.lastDate > lastDate)) lastDate = item.lastDate;

    if (item.startDate) {
      let day = dailyMap.get(item.startDate);
      if (!day) {
        day = { date: item.startDate, messageCount: 0, sessionCount: 0, toolCallCount: 0 };
        dailyMap.set(item.startDate, day);
      }
      day.sessionCount += 1;
    }

    for (const [date, b] of Object.entries(item.daily || {})) {
      let day = dailyMap.get(date);
      if (!day) {
        day = { date, messageCount: 0, sessionCount: 0, toolCallCount: 0 };
        dailyMap.set(date, day);
      }
      day.messageCount += b.messageCount || 0;
      day.toolCallCount += b.toolCallCount || 0;

      if (b.tokensByModel && Object.keys(b.tokensByModel).length) {
        let tokByModel = dailyTokensMap.get(date);
        if (!tokByModel) {
          tokByModel = {};
          dailyTokensMap.set(date, tokByModel);
        }
        for (const [model, count] of Object.entries(b.tokensByModel)) {
          tokByModel[model] = (tokByModel[model] || 0) + count;
        }
      }
    }

    for (const [model, u] of Object.entries(item.modelUsage || {})) {
      let mu = modelUsage[model];
      if (!mu) {
        mu = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
        modelUsage[model] = mu;
      }
      mu.inputTokens += u.inputTokens || 0;
      mu.outputTokens += u.outputTokens || 0;
      mu.cacheReadInputTokens += u.cacheReadInputTokens || 0;
      mu.cacheCreationInputTokens += u.cacheCreationInputTokens || 0;
    }
  }

  if (totalSessions === 0) return null;

  const dailyActivity = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const dailyModelTokens = [...dailyTokensMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, tokensByModel]) => ({ date, tokensByModel }));

  return {
    id,
    label,
    totalSessions,
    totalMessages,
    lastDate,
    dailyActivity,
    dailyModelTokens,
    modelUsage,
  };
}

/**
 * Scan Codex and/or Antigravity transcripts using a per-file (mtimeMs, size)
 * cache so unchanged transcripts are never re-parsed.
 */
function collectHarnessStats({ codex = true, agy = true, cachePath = null } = {}) {
  const cache = loadCache(cachePath);
  const filesCache = cache.files;
  let dirty = false;
  const seenKeys = new Set();

  const readCachedOrParse = (cacheKey, filePath, parser) => {
    seenKeys.add(cacheKey);
    let stat;
    try { stat = fs.statSync(filePath); } catch { return null; }
    const existing = filesCache[cacheKey];
    if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
      return existing.data;
    }
    const parsed = parser(filePath);
    if (parsed) {
      filesCache[cacheKey] = { mtimeMs: stat.mtimeMs, size: stat.size, data: parsed };
      dirty = true;
    }
    return parsed;
  };

  let codexStats = null;
  if (codex && codexHarness.available()) {
    const parsedList = [];
    for (const folder of codexHarness.listFolders()) {
      const stripped = folder.slice(codexHarness.folderPrefix.length);
      const dir = codexHarness.folderPath(stripped);
      for (const filePath of codexHarness.listTranscripts(dir)) {
        const parsed = readCachedOrParse(`codex:${filePath}`, filePath, parseCodexTranscriptStats);
        if (parsed) parsedList.push(parsed);
      }
    }
    codexStats = aggregateParsedFiles('codex', 'Codex', parsedList);
  }

  let agyStats = null;
  if (agy && agyHarness.available()) {
    const summaries = agyHarness.readSummaryIndex();
    const parsedList = [];
    for (const folder of agyHarness.listFolders()) {
      const convId = folder.slice(agyHarness.folderPrefix.length);
      const meta = summaries instanceof Map ? summaries.get(convId) : null;
      if (meta?.isSubagent) continue;
      const dir = agyHarness.folderPath(convId);
      for (const filePath of agyHarness.listTranscripts(dir)) {
        const parsed = readCachedOrParse(
          `agy:${filePath}`,
          filePath,
          (p) => parseAgyTranscriptStats(p, { isSubagent: false, fallbackTimestamp: meta?.lastUserInputTime || null }),
        );
        if (parsed) parsedList.push(parsed);
      }
    }
    agyStats = aggregateParsedFiles('agy', 'Antigravity', parsedList);
  }

  // Prune stale cache entries only for harnesses we actually scanned this run.
  for (const key of Object.keys(filesCache)) {
    if (key.startsWith('codex:') && codex && !seenKeys.has(key)) {
      delete filesCache[key];
      dirty = true;
    } else if (key.startsWith('agy:') && agy && !seenKeys.has(key)) {
      delete filesCache[key];
      dirty = true;
    }
  }

  if (dirty) saveCache(cachePath, cache);

  return { codex: codexStats, agy: agyStats };
}

function normalizeDailyActivity(rawDaily) {
  if (Array.isArray(rawDaily)) {
    return rawDaily.filter(e => e && e.date).map(e => ({
      date: e.date,
      messageCount: Number(e.messageCount) || 0,
      sessionCount: Number(e.sessionCount) || 0,
      toolCallCount: Number(e.toolCallCount) || 0,
    }));
  }
  if (rawDaily && typeof rawDaily === 'object') {
    return Object.entries(rawDaily).map(([date, data]) => ({
      date,
      messageCount: typeof data === 'number' ? data : (Number(data?.messageCount || data?.messages || data?.count) || 0),
      sessionCount: typeof data === 'object' && data ? (Number(data.sessionCount) || 0) : 0,
      toolCallCount: typeof data === 'object' && data ? (Number(data.toolCallCount) || 0) : 0,
    }));
  }
  return [];
}

/**
 * Merge Claude's stats-cache object with aggregated Codex and Antigravity
 * transcript stats into one Activity payload for stats-view.js.
 */
function mergeActivityStats({ claude = null, codex = null, agy = null } = {}) {
  const dailyMap = new Map();
  const dailyTokensMap = new Map();
  const modelUsage = {};
  const sources = [];

  let totalSessions = 0;
  let totalMessages = 0;
  let lastComputedDate = null;

  const updateLastDate = (d) => {
    if (d && (!lastComputedDate || d > lastComputedDate)) lastComputedDate = d;
  };

  const mergeDaily = (entries) => {
    let msgSum = 0;
    let sessSum = 0;
    for (const entry of entries) {
      if (!entry.date) continue;
      updateLastDate(entry.date);
      let day = dailyMap.get(entry.date);
      if (!day) {
        day = { date: entry.date, messageCount: 0, sessionCount: 0, toolCallCount: 0 };
        dailyMap.set(entry.date, day);
      }
      day.messageCount += entry.messageCount || 0;
      day.sessionCount += entry.sessionCount || 0;
      day.toolCallCount += entry.toolCallCount || 0;
      msgSum += entry.messageCount || 0;
      sessSum += entry.sessionCount || 0;
    }
    return { msgSum, sessSum };
  };

  const mergeDailyTokens = (entries) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (!entry?.date || !entry.tokensByModel) continue;
      let tokByModel = dailyTokensMap.get(entry.date);
      if (!tokByModel) {
        tokByModel = {};
        dailyTokensMap.set(entry.date, tokByModel);
      }
      for (const [model, count] of Object.entries(entry.tokensByModel)) {
        tokByModel[model] = (tokByModel[model] || 0) + (Number(count) || 0);
      }
    }
  };

  const mergeModelUsage = (usageObj) => {
    if (!usageObj || typeof usageObj !== 'object') return;
    for (const [model, u] of Object.entries(usageObj)) {
      if (!u || typeof u !== 'object') continue;
      let mu = modelUsage[model];
      if (!mu) {
        mu = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
        modelUsage[model] = mu;
      }
      mu.inputTokens += Number(u.inputTokens) || 0;
      mu.outputTokens += Number(u.outputTokens) || 0;
      mu.cacheReadInputTokens += Number(u.cacheReadInputTokens) || 0;
      mu.cacheCreationInputTokens += Number(u.cacheCreationInputTokens) || 0;
    }
  };

  if (claude && typeof claude === 'object') {
    const claudeDaily = normalizeDailyActivity(claude.dailyActivity);
    const { msgSum, sessSum } = mergeDaily(claudeDaily);
    mergeDailyTokens(claude.dailyModelTokens);
    mergeModelUsage(claude.modelUsage);

    const claudeMessages = Math.max(Number(claude.totalMessages) || 0, msgSum);
    const claudeSessions = Number(claude.totalSessions) || sessSum;
    totalMessages += claudeMessages;
    totalSessions += claudeSessions;
    updateLastDate(claude.lastComputedDate || null);

    sources.push({
      id: 'claude',
      label: 'Claude',
      kind: 'cache',
      lastUpdated: claude.lastComputedDate || null,
      sessions: claudeSessions,
      messages: claudeMessages,
    });
  }

  for (const extra of [codex, agy]) {
    if (!extra || !extra.totalSessions) continue;
    mergeDaily(extra.dailyActivity || []);
    mergeDailyTokens(extra.dailyModelTokens);
    mergeModelUsage(extra.modelUsage);
    totalSessions += extra.totalSessions;
    totalMessages += extra.totalMessages || 0;
    updateLastDate(extra.lastDate || null);

    sources.push({
      id: extra.id,
      label: extra.label,
      kind: 'transcripts',
      lastUpdated: extra.lastDate || null,
      sessions: extra.totalSessions,
      messages: extra.totalMessages || 0,
    });
  }

  if (sources.length === 0) return null;

  return {
    dailyActivity: [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    dailyModelTokens: [...dailyTokensMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, tokensByModel]) => ({ date, tokensByModel })),
    modelUsage,
    totalSessions,
    totalMessages,
    lastComputedDate: lastComputedDate || 'unknown',
    sources,
  };
}

module.exports = {
  toLocalDateKey,
  parseCodexTranscriptStats,
  parseAgyTranscriptStats,
  collectHarnessStats,
  mergeActivityStats,
};
