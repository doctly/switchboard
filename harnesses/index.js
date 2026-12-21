// Harness registry.
//
// A "harness" is a CLI that drives a model and records its sessions on disk —
// `claude`, `codex`, and `agy`. Each one owns its transcript layout, its
// transcript format, and its launch flags; the rest of the app addresses them
// only through the shape below.
//
// Note the name: `agent` already means a Claude *subagent* elsewhere in this
// codebase (session_cache.agentId, subagentType), so a harness is deliberately
// not called an agent.
//
// Every harness module exports:
//
//   id              string, matches session_cache.runtime
//   label           display name
//   binary          the executable name
//   folderPrefix    namespace for its folder keys, or null for the default one
//   groupsByProject is one folder exactly one project (Claude) or many (Codex)
//   available()     is this harness usable on this machine
//   sessionsRoot()  directory holding all its transcripts
//   listFolders()   folder keys under that root
//   folderPath(f)   folder key → absolute directory
//   listTranscripts(dir)       absolute transcript paths in a folder directory
//   sessionIdFromPath(file)    transcript path → session id, without reading it
//   transcriptPath(row)        cached row → absolute transcript path
//   readSessionFile(file, folder, projectPath, prev?) → session row, or null
//     prev is optional cached parser state; harnesses may ignore it.
//   titleIndexPath()           optional external title-index path
//   readSessionTitles()        optional Map<sessionId, title> from that index
//   buildLaunchArgs({ sessionId, isNew, options }) → argv after the binary

const fs = require('fs');
const claude = require('./claude');
const codex = require('./codex');
const agy = require('./agy');

const HARNESSES = { [claude.id]: claude, [codex.id]: codex, [agy.id]: agy };

const DEFAULT_HARNESS = claude.id;

/** Look up a harness by id, falling back to Claude for rows written before
 *  the harness column existed (and for any unknown value). */
function getHarness(harnessId) {
  return HARNESSES[harnessId] || HARNESSES[DEFAULT_HARNESS];
}

/** Every registered harness, whether or not it is usable here. */
function allHarnesses() {
  return Object.values(HARNESSES);
}

/** Harnesses that can actually be used on this machine. */
function availableHarnesses() {
  return allHarnesses().filter(h => h.available());
}

/**
 * Which harness a session_cache.folder key belongs to.
 *
 * Keys are namespaced by prefix so one column can address every harness's
 * layout. Claude's keys are unprefixed (encoded project paths), so it is the
 * fallback — which also makes rows written before this existed resolve
 * correctly without a backfill.
 */
function harnessForFolder(folder) {
  for (const h of allHarnesses()) {
    if (h.folderPrefix && String(folder).startsWith(h.folderPrefix)) return h;
  }
  return getHarness(DEFAULT_HARNESS);
}

/** Absolute transcript path for a cached session row. */
function transcriptPath(row) {
  return getHarness(row.runtime).transcriptPath(row);
}

/**
 * What an OSC 9;4 progress report means for a session's busy state.
 *
 * `4;1/2/3` start or update progress, `4;0` ends it. The catch is that `4;0`
 * also arrives when nothing was running, and any child process in the PTY can
 * emit these — so it only clears a busy state the terminal title does not
 * currently contradict. The title comes from the CLI itself and is the more
 * trustworthy signal; a subprocess's progress bar must never be able to report
 * the CLI as idle while it is visibly working.
 */
function progressBusyState({ level, titleBusy }) {
  if (level === '0') return titleBusy ? null : 'idle';
  if (level === '1' || level === '2' || level === '3') return 'busy';
  return null;
}

function decodeBase64Field(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    return Buffer.from(value, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Parse an OSC 7501 Program Status Protocol payload (`key=value:key=value`).
 *
 * Maps protocol states onto Switchboard's busy/idle/attention model:
 *   working                       → 'busy'
 *   blocked                       → 'attention'
 *   idle | done | error | clear   → 'idle'
 */
function parseStatusReport(payload) {
  const text = String(payload || '').trim();
  if (!text || text === '?') return null;

  const fields = {};
  for (const part of text.split(':')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1);
    if (key) fields[key] = val;
  }

  let state = null;
  if (fields.state === 'working') state = 'busy';
  else if (fields.state === 'blocked') state = 'attention';
  else if (fields.state === 'idle' || fields.state === 'done' || fields.state === 'error' || fields.state === 'clear') {
    state = 'idle';
  }
  if (!state) return null;

  return {
    state,
    rawState: fields.state,
    kind: fields.kind || null,
    app: fields.app || null,
    id: fields.id || null,
    title: decodeBase64Field(fields.title),
    message: decodeBase64Field(fields.msg),
  };
}

/**
 * Read the last chunk of a JSONL transcript and return complete lines in
 * reverse order (newest first), keeping reads bounded for large sessions.
 */
function readTailLines(filePath, maxBytes = 256 * 1024) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.size) return [];
    const readSize = Math.min(stat.size, maxBytes);
    const offset = stat.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    const bytes = fs.readSync(fd, buf, 0, readSize, offset);
    let text = buf.toString('utf8', 0, bytes);
    if (offset > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text.split('\n').filter(Boolean).reverse();
  } catch {
    return [];
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * Estimate a model's context window size when the transcript doesn't record
 * one explicitly (Codex provides `model_context_window`; Claude/AGY do not).
 */
function inferContextWindow(model, contextTokens = 0) {
  const m = String(model || '').toLowerCase();
  let win = null;
  if (/\[1m\]/.test(m) || /^gemini/.test(m)) {
    win = 1_000_000;
  } else if (/claude-(?:opus|sonnet)-(?:4[.-]6|[5-9])/.test(m)) {
    win = 1_000_000;
  } else if (/claude/.test(m)) {
    win = 200_000;
  }
  if (win && contextTokens > win) {
    if (contextTokens <= 1_000_000) win = 1_000_000;
    else if (contextTokens <= 2_000_000) win = 2_000_000;
    else win = null;
  }
  return win;
}

/** Read latest context-window usage for a cached/active session row. */
function readContextUsage(row) {
  if (!row) return null;
  const h = getHarness(row.runtime);
  if (!h?.readContextUsage) return null;
  const filePath = h.transcriptPath(row);
  if (!filePath) return null;
  return h.readContextUsage(filePath, { readTailLines, inferContextWindow });
}

module.exports = {
  HARNESSES, DEFAULT_HARNESS, progressBusyState, parseStatusReport,
  getHarness, allHarnesses, availableHarnesses,
  harnessForFolder, transcriptPath,
  readTailLines, inferContextWindow, readContextUsage,
};
