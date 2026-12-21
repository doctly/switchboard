// Google Antigravity CLI (`agy`) harness.
//
// Antigravity stores transcripts and metadata under ~/.gemini/antigravity-cli:
//
//   - transcripts: brain/<conversationId>/.system_generated/logs/transcript.jsonl
//   - metadata & titles: conversation_summaries.db (SQLite)
//
// Each conversation lives in its own UUID directory under brain/, so folder keys
// are `agy/<conversationId>` and folderPath() resolves straight to the logs/
// directory where transcript.jsonl sits — keeping folder-index-state's mtime
// gate working without changes. Project paths (workspace_uris), titles, and
// subagent parent links come from conversation_summaries.db.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const { scanLines } = require('../jsonl-scan');

/**
 * Open a SQLite file read-only, preferring better-sqlite3 (compiled for
 * Electron's ABI) and falling back to Node's built-in `node:sqlite` when
 * running under plain `node` (e.g. unit tests).
 */
function openReadOnlySqlite(dbPath) {
  try {
    const Database = require('better-sqlite3');
    return new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  } catch (err) {
    if (err?.code !== 'ERR_DLOPEN_FAILED' && err?.code !== 'MODULE_NOT_FOUND') throw err;
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
  }
}

const id = 'agy';
const label = 'Antigravity';
const binary = 'agy';

// Folder keys are `agy/<uuid>`. encodeProjectPath emits [a-zA-Z0-9-] only, so
// a key containing '/' can never collide with a Claude folder key.
const folderPrefix = 'agy/';

// Each agy folder is a single conversation whose workspace comes from
// conversation_summaries.db rather than the directory name.
const groupsByProject = false;

// `agy` supports /fork inside the TUI, not via a CLI launch flag.
const supportsFork = false;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSCRIPT_FILENAME = 'transcript.jsonl';

// --- Layout ---

function agyHome() {
  return process.env.ANTIGRAVITY_CLI_HOME
    ? path.resolve(process.env.ANTIGRAVITY_CLI_HOME)
    : path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

function sessionsRoot() {
  return path.join(agyHome(), 'brain');
}

function summariesDbPath() {
  return path.join(agyHome(), 'conversation_summaries.db');
}

/**
 * Antigravity stores conversation titles, workspace URIs, and subagent parent
 * links in conversation_summaries.db (SQLite, typically in WAL mode).
 */
function titleIndexPath() {
  return summariesDbPath();
}

function statSignature(filePath) {
  try {
    const s = fs.statSync(filePath);
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch (err) {
    if (err?.code === 'ENOENT') return 'ENOENT';
    return null;
  }
}

function parseWorkspaceUri(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(trimmed) ? trimmed : null;
}

function extractProjectPath(workspaceUris) {
  if (!workspaceUris) return null;
  if (Array.isArray(workspaceUris)) {
    for (const uri of workspaceUris) {
      const p = parseWorkspaceUri(uri);
      if (p) return p;
    }
    return null;
  }
  if (typeof workspaceUris === 'string') {
    const trimmed = workspaceUris.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
      try {
        return extractProjectPath(JSON.parse(trimmed));
      } catch {
        return null;
      }
    }
    return parseWorkspaceUri(trimmed);
  }
  return null;
}

/** Normalize SQLite timestamps like "2026-12-21 16:45:00.0946+00:00" to ISO-8601. */
function normalizeTimestamp(ts) {
  if (typeof ts !== 'string' || !ts.trim()) return null;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

let cachedSummaryIndex = null;

/**
 * Read conversation metadata from conversation_summaries.db, cached against the
 * stat signature of both the main database and its WAL file.
 *
 * Returns a Map<conversationId, meta>, an empty Map when the database does not
 * exist yet, or null when it exists but cannot be read.
 */
function readSummaryIndex() {
  const dbPath = summariesDbPath();
  const dbSig = statSignature(dbPath);
  if (dbSig === 'ENOENT') {
    cachedSummaryIndex = null;
    return new Map();
  }
  if (!dbSig) return null;

  const walSig = statSignature(dbPath + '-wal');
  if (cachedSummaryIndex
      && cachedSummaryIndex.dbPath === dbPath
      && cachedSummaryIndex.dbSig === dbSig
      && cachedSummaryIndex.walSig === walSig) {
    return cachedSummaryIndex.entries;
  }

  let db;
  try {
    db = openReadOnlySqlite(dbPath);
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, workspace_uris,
             parent_conversation_id, nesting_depth,
             last_modified_time, last_user_input_time
      FROM conversation_summaries
    `).all();
    const entries = new Map();
    for (const row of rows) {
      if (!row || typeof row.conversation_id !== 'string' || !row.conversation_id) continue;
      const title = typeof row.title === 'string' ? row.title.trim() : '';
      const preview = typeof row.preview === 'string' ? row.preview.trim() : '';
      const isSubagent = Boolean(row.parent_conversation_id) || Number(row.nesting_depth) > 0;
      entries.set(row.conversation_id, {
        title: title || null,
        preview: preview || null,
        projectPath: extractProjectPath(row.workspace_uris),
        isSubagent,
        lastModifiedTime: normalizeTimestamp(row.last_modified_time),
        lastUserInputTime: normalizeTimestamp(row.last_user_input_time),
      });
    }
    cachedSummaryIndex = { dbPath, dbSig, walSig, entries };
    return entries;
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch {} }
  }
}

function readSessionTitles() {
  const index = readSummaryIndex();
  if (!(index instanceof Map)) return null;
  const titles = new Map();
  for (const [conversationId, meta] of index) {
    titles.set(conversationId, meta.title || null);
  }
  return titles;
}

function available() {
  return fs.existsSync(sessionsRoot());
}

/**
 * Every conversation folder under brain/ that has a logs directory, as prefixed
 * keys (`agy/<uuid>`).
 */
function listFolders() {
  const root = sessionsRoot();
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const folders = [];
  for (const d of entries) {
    if (!d.isDirectory() || !UUID_RE.test(d.name)) continue;
    const logsDir = path.join(root, d.name, '.system_generated', 'logs');
    if (fs.existsSync(logsDir)) {
      folders.push(`${folderPrefix}${d.name}`);
    }
  }
  return folders;
}

/** Takes the key with folderPrefix stripped (the conversation UUID). */
function folderPath(folder) {
  return path.join(sessionsRoot(), String(folder), '.system_generated', 'logs');
}

function folderForProject() {
  return null;
}

function deriveProjectPath() {
  return null;
}

/**
 * Map a recursive fs.watch filename under sessionsRoot() to a folder key.
 * Transcripts live at `<uuid>/.system_generated/logs/transcript.jsonl`.
 */
function folderFromWatchEvent(filename) {
  if (!filename) return null;
  const parts = String(filename).split(/[\\/]/);
  if (parts.length !== 4) return null;
  if (!UUID_RE.test(parts[0])) return null;
  if (parts[1] !== '.system_generated' || parts[2] !== 'logs' || parts[3] !== TRANSCRIPT_FILENAME) return null;
  return folderPrefix + parts[0];
}

function listTranscripts(dir) {
  const filePath = path.join(dir, TRANSCRIPT_FILENAME);
  return fs.existsSync(filePath) ? [filePath] : [];
}

/**
 * Extract conversation UUID from `.../brain/<uuid>/.system_generated/logs/transcript.jsonl`.
 */
function sessionIdFromPath(filePath) {
  if (path.basename(filePath) !== TRANSCRIPT_FILENAME) return null;
  const logsDir = path.dirname(filePath);
  if (path.basename(logsDir) !== 'logs') return null;
  const sysDir = path.dirname(logsDir);
  if (path.basename(sysDir) !== '.system_generated') return null;
  const convId = path.basename(path.dirname(sysDir));
  return UUID_RE.test(convId) ? convId : null;
}

function transcriptPath({ sessionId, sessionFile }) {
  if (sessionFile) return sessionFile;
  if (sessionId && UUID_RE.test(sessionId)) {
    return path.join(folderPath(sessionId), TRANSCRIPT_FILENAME);
  }
  return null;
}

// --- Transcript parsing ---

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const SCAFFOLDING_BLOCKS_RE = /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE)>/g;

/** Strip Antigravity's wrapper tags from a USER_INPUT entry's content. */
function extractUserRequest(content) {
  if (typeof content !== 'string') return '';
  const match = USER_REQUEST_RE.exec(content);
  if (match) return match[1].trim();
  return content.replace(SCAFFOLDING_BLOCKS_RE, '').trim();
}

/**
 * Parse one `transcript.jsonl` into Switchboard's cached session shape.
 *
 * Streams line-by-line via scanLines so large tool outputs in GENERIC entries
 * never require loading the whole transcript into memory.
 */
function readSessionFile(filePath, folder, fallbackProjectPath = null) {
  try {
    const stat = fs.statSync(filePath);
    const sessionId = sessionIdFromPath(filePath);
    if (!sessionId) return null;

    const summaries = readSummaryIndex();
    const meta = summaries instanceof Map ? summaries.get(sessionId) : null;
    if (meta?.isSubagent) return null;

    const projectPath = meta?.projectPath || fallbackProjectPath || null;
    if (!projectPath) return null;

    let summary = '';
    let messageCount = 0;
    const textParts = [];
    let firstTimestamp = null;
    let lastTimestamp = null;

    const onLine = line => {
      if (!line) return;
      let entry;
      try { entry = JSON.parse(line); } catch { return; }

      const ts = typeof entry.created_at === 'string' ? entry.created_at : null;
      if (ts && (!firstTimestamp || ts < firstTimestamp)) firstTimestamp = ts;

      if (entry.type === 'USER_INPUT') {
        const text = extractUserRequest(entry.content);
        if (!text) return;
        if (ts && (!lastTimestamp || ts > lastTimestamp)) lastTimestamp = ts;
        messageCount++;
        if (!summary) summary = text.slice(0, 120);
        textParts.push(text);
        return;
      }

      if (entry.type === 'PLANNER_RESPONSE') {
        const text = typeof entry.content === 'string' ? entry.content.trim() : '';
        if (!text) return;
        if (ts && (!lastTimestamp || ts > lastTimestamp)) lastTimestamp = ts;
        messageCount++;
        textParts.push(text);
      }
    };

    const scan = scanLines(filePath, 0, onLine, stat.size);
    if (scan.tail && !scan.stopped) onLine(scan.tail);

    if (!summary && meta?.preview) summary = meta.preview.slice(0, 120);
    if (!summary || messageCount < 1) return null;

    return {
      sessionId,
      folder,
      projectPath,
      runtime: id,
      sessionFile: filePath,
      summary,
      firstPrompt: summary,
      created: firstTimestamp || meta?.lastUserInputTime || stat.birthtime.toISOString(),
      modified: lastTimestamp || firstTimestamp || meta?.lastModifiedTime || stat.mtime.toISOString(),
      fileMtime: stat.mtime.toISOString(),
      messageCount,
      textContent: textParts.join('\n'),
      slug: null,
      customTitle: null,
      aiTitle: meta?.title || null,
    };
  } catch {
    return null;
  }
}

/** Unwrap JSON-encoded string argument values emitted in agy tool_calls. */
function decodeToolArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args ?? {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string') {
      try { out[k] = JSON.parse(v); continue; } catch {}
    }
    out[k] = v;
  }
  return out;
}

/**
 * Rewrite Antigravity's transcript.jsonl records into the Claude-compatible
 * record shape that Switchboard's JSONL viewer renders.
 */
function toViewerEntries(entries) {
  const out = [];
  const pendingToolIds = [];

  for (const entry of entries || []) {
    if (!entry || typeof entry !== 'object') continue;
    const timestamp = entry.created_at || null;

    if (entry.type === 'USER_INPUT') {
      const text = extractUserRequest(entry.content);
      if (!text) continue;
      out.push({
        type: 'user',
        timestamp,
        message: { role: 'user', content: [{ type: 'text', text }] },
      });
      continue;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      const blocks = [];
      if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
        blocks.push({ type: 'thinking', thinking: entry.thinking.trim() });
      }
      if (typeof entry.content === 'string' && entry.content.trim()) {
        blocks.push({ type: 'text', text: entry.content });
      }
      if (Array.isArray(entry.tool_calls)) {
        entry.tool_calls.forEach((tc, idx) => {
          if (!tc) return;
          const callId = `${entry.step_index ?? out.length}:${idx}`;
          pendingToolIds.push(callId);
          blocks.push({
            type: 'tool_use',
            id: callId,
            name: tc.name || 'tool',
            input: decodeToolArgs(tc.args),
          });
        });
      }
      if (blocks.length) {
        out.push({
          type: 'assistant',
          timestamp,
          message: { role: 'assistant', content: blocks },
        });
      }
      continue;
    }

    if (entry.type === 'GENERIC') {
      const content = typeof entry.content === 'string' ? entry.content : '';
      const toolUseId = pendingToolIds.shift() || null;
      if (!content && !toolUseId) continue;
      out.push({
        type: 'user',
        timestamp,
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: toolUseId,
            content,
            is_error: typeof entry.exit_code === 'number' && entry.exit_code !== 0,
          }],
        },
      });
    }
  }
  return out;
}

/** Latest context-window usage from the tail of an agy transcript.jsonl. */
function readContextUsage(filePath, { readTailLines, inferContextWindow }) {
  for (const line of readTailLines(filePath)) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'PLANNER_RESPONSE') continue;
    const input = typeof entry.input_tokens === 'number' ? entry.input_tokens : 0;
    const cacheRead = typeof entry.cache_read_tokens === 'number' ? entry.cache_read_tokens : 0;
    const contextTokens = input + cacheRead;
    if (contextTokens <= 0) continue;
    const model = typeof entry.model === 'string' ? entry.model : '';
    const contextWindow = inferContextWindow(model, contextTokens);
    const percent = contextWindow ? Math.min(100, Math.round((contextTokens / contextWindow) * 100)) : null;
    return { contextTokens, contextWindow, percent, model };
  }
  return null;
}

// --- New-session detection ---
//
// `agy` mints its own conversation UUID on new sessions and does not take a
// pre-assigned id on the command line. When launched with a per-tab --log-file,
// the CLI client writes the exact conversation UUID it creates/streams there
// (even when attached to a shared `agy server`), so each tab matches only its
// own conversation and never swaps with sibling tabs or external terminals.

function needsIdDetection({ isNew }) {
  return !!isNew;
}

function launchLogFile(tempId) {
  const safe = String(tempId).replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(os.tmpdir(), `switchboard-agy-${safe}.log`);
}

// `server.go` logs `Created conversation <uuid>` (embedded mode);
// `conversation_manager.go` runs in the CLI client process and logs
// `Streaming conversation <uuid>` / `Forwarding user message to conversation <uuid>`
// in both embedded and shared `--server` modes.
const LOG_CONVERSATION_RE = /(?:Created conversation|Streaming conversation|Forwarding user message to conversation)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const MAX_LOG_SCAN_BYTES = 2 * 1024 * 1024;

function readLogConversationIds(logFile) {
  if (!logFile) return null;
  let fd = null;
  try {
    fd = fs.openSync(logFile, 'r');
    const stat = fs.fstatSync(fd);
    const size = Math.min(stat.size, MAX_LOG_SCAN_BYTES);
    const offset = Math.max(0, stat.size - size);
    const buf = Buffer.alloc(size);
    const bytes = fs.readSync(fd, buf, 0, size, offset);
    const text = buf.toString('utf8', 0, bytes);
    const ids = new Set();
    LOG_CONVERSATION_RE.lastIndex = 0;
    let match;
    while ((match = LOG_CONVERSATION_RE.exec(text)) !== null) {
      ids.add(match[1].toLowerCase());
    }
    return ids;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

function readFirstTimestamp(filePath) {
  let head;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.toString('utf8', 0, bytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const newline = head.indexOf('\n');
  const firstLine = newline === -1 ? head : head.slice(0, newline);
  if (!firstLine.trim()) return null;
  try {
    const entry = JSON.parse(firstLine);
    return typeof entry?.created_at === 'string' ? entry.created_at : null;
  } catch {
    return null;
  }
}

function readLaunchSignals(filePath) {
  const sessionId = sessionIdFromPath(filePath);
  if (!sessionId) return null;

  const summaries = readSummaryIndex();
  const meta = summaries instanceof Map ? summaries.get(sessionId) : null;

  // Prefer the transcript's first entry timestamp (immutable conversation start)
  // over last_user_input_time, which advances on every follow-up turn in an
  // existing conversation and would otherwise cause a fresh Switchboard tab to
  // latch onto an older active chat in the same workspace.
  let startedAt = readFirstTimestamp(filePath) || meta?.lastUserInputTime;
  if (!startedAt) {
    try { startedAt = fs.statSync(filePath).birthtime.toISOString(); } catch {}
  }

  return {
    sessionId,
    originator: null,
    forkedFrom: null,
    cwd: meta?.projectPath || null,
    startedAt,
    isSubagent: !!meta?.isSubagent,
  };
}

const SPAWN_SKEW_MS = 5000;

function isExactLaunchMatch(signals, { logFile } = {}) {
  if (!signals || signals.isSubagent || !signals.sessionId || !logFile) return false;
  const ids = readLogConversationIds(logFile);
  return !!ids && ids.has(signals.sessionId.toLowerCase());
}

function matchesLaunch(signals, { projectPath, spawnedAt, logFile }) {
  if (!signals || signals.isSubagent || !signals.sessionId) {
    return false;
  }

  // When Switchboard owns a per-tab --log-file, require an exact UUID match
  // from that tab's log rather than guessing by workspace + timestamp. This
  // prevents idle tabs from swapping conversations or stealing external runs.
  if (logFile) {
    return isExactLaunchMatch(signals, { logFile });
  }

  if (!projectPath || !signals.cwd) return false;
  if (path.resolve(signals.cwd) !== path.resolve(projectPath)) return false;
  if (!signals.startedAt) return false;
  const started = Date.parse(signals.startedAt);
  return Number.isFinite(started) && started >= spawnedAt - SPAWN_SKEW_MS;
}

// --- Activity signalling ---

const SPINNER_MIN = 0x2800, SPINNER_MAX = 0x28FF;
const HALF_CIRCLE_MIN = 0x25D0, HALF_CIRCLE_MAX = 0x25D3;

function parseTitleState(title) {
  const text = String(title || '');
  if (!text) return null;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if ((code >= SPINNER_MIN && code <= SPINNER_MAX) ||
        (code >= HALF_CIRCLE_MIN && code <= HALF_CIRCLE_MAX)) return 'busy';
  }
  return null;
}

function classifyNotification(message) {
  const text = String(message || '').trim();
  if (!text) return null;
  if (/attention|approval|permission|blocked|confirm|question/i.test(text)) return 'attention';
  if (/done|ready|waiting|finished|complete/i.test(text)) return 'idle';
  return null;
}

// --- Launch ---

const AGY_MODES = new Set(['accept-edits', 'auto', 'plan']);
const AGY_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Argv for the `agy` binary.
 *
 * Claude- and Codex-specific options in the shared options bag are ignored so
 * unknown flags never fail a launch.
 */
function buildLaunchArgs({ sessionId, isNew, options }) {
  const args = [];

  if (options?.addDirs) {
    const dirs = String(options.addDirs).split(',').map(d => d.trim()).filter(Boolean);
    for (const dir of dirs) args.push('--add-dir', dir);
  }

  if (!isNew && !options?.forkFrom && sessionId) {
    args.push('--conversation', String(sessionId));
  } else if (isNew && !options?.forkFrom && options?.logFile) {
    args.push('--log-file', String(options.logFile));
  }

  if (options) {
    if (options.dangerouslySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    } else if (AGY_MODES.has(options.agyMode)) {
      args.push('--mode', options.agyMode);
    }

    if (options.agySandbox) {
      args.push('--sandbox');
    }
    if (options.agyModel) {
      args.push('--model', String(options.agyModel));
    }
    if (AGY_EFFORTS.has(options.agyEffort)) {
      args.push('--effort', options.agyEffort);
    }
  }

  if (isNew && !options?.forkFrom && options?.initialPrompt) {
    args.push('--prompt-interactive', String(options.initialPrompt));
  }

  return args;
}

module.exports = {
  id, label, binary, folderPrefix, groupsByProject, supportsFork,
  agyHome, available, sessionsRoot, summariesDbPath,
  titleIndexPath, readSummaryIndex, readSessionTitles,
  listFolders, folderPath, folderForProject, folderFromWatchEvent,
  listTranscripts, sessionIdFromPath, transcriptPath,
  deriveProjectPath,
  extractUserRequest, readSessionFile, toViewerEntries, readContextUsage,
  needsIdDetection, launchLogFile, readLogConversationIds, readLaunchSignals, matchesLaunch, isExactLaunchMatch,
  parseTitleState, classifyNotification,
  buildLaunchArgs,
};
