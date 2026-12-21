// --- Terminal management ---
// Key bindings, write buffering, xterm instance lifecycle, drag-and-drop.
//
// Depends on globals: openSessions, activeSessionId, TERMINAL_THEME, terminalsEl,
// gridViewActive, gridCards, gridViewerCount, placeholder, terminalHeader,
// sessionMap, activePtyIds (app.js)
// Depends on: toggleGridView, isSessionNavKey, handleSessionNavKey, focusGridCard,
// wrapInGridCard, showGridView (grid-view.js)
// Depends on: shellEscape (utils.js)

// --- Terminal key bindings ---
// Shift+Enter → kitty protocol (CSI 13;2u) so Claude Code treats it as newline, not submit.
// Two layers needed:
//   1. attachCustomKeyEventHandler returning false — blocks xterm's key pipeline (onKey/onData)
//   2. preventDefault on capture-phase keydown — prevents browser inserting \n into textarea
const isMac = typeof window !== 'undefined' && window.api && window.api.platform === 'darwin';

// True when a keydown is being consumed by an IME (e.g. Korean/Japanese/Chinese)
// to compose a character. Chromium reports keyCode 229 for such keydowns, and
// sets isComposing while a composition is active. xterm's own _keyDown defers to
// its composition helper in this state — but only if our custom handler lets the
// event through (returns true) instead of intercepting it.
function isImeComposing(e) {
  return e.isComposing === true || e.keyCode === 229;
}

// Whether a Space keydown should be written straight to the PTY (the push-to-talk
// key-repeat path from #22) rather than left to xterm. It must NOT fire during IME
// composition: preventDefault-ing the Space there drops the in-progress syllable
// (e.g. Korean "녕 " came out as " 녕" or lost the syllable entirely).
function shouldSendSpaceDirectly(e) {
  return e.key === ' '
    && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey
    && !isImeComposing(e);
}

// Decode an OSC 52 payload into the text the program wants on the clipboard.
// Payload is "<selection>;<base64>", e.g. "c;aGVsbG8=".
//
// Returns null when there is nothing to write — an empty payload, or a read-back
// query ("<selection>;?"). The read-back case is a deliberate refusal, not a gap:
// answering it would write the user's clipboard contents back into the terminal,
// letting any program running in the session exfiltrate whatever they last
// copied. We consume the sequence and stay silent. Do not "finish" this by
// implementing the query response.
//
// Throws on malformed base64 (atob), which the caller reports as unhandled.
function decodeOsc52Payload(payload) {
  const sep = payload.indexOf(';');
  const b64 = sep === -1 ? payload : payload.slice(sep + 1);
  if (!b64 || b64 === '?') return null;
  const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function setupTerminalKeyBindings(terminal, container, getSessionId, { onFind } = {}) {
  terminal.attachCustomKeyEventHandler((e) => {
    // Cmd/Ctrl+F → open terminal search bar
    if (e.key === 'f' && (isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey) {
      if (e.type === 'keydown' && onFind) onFind();
      return false;
    }

    // Cmd/Ctrl+Shift+G → toggle grid view
    if (e.key === 'g' && (isMac ? e.metaKey : e.ctrlKey) && e.shiftKey && !e.altKey) {
      if (e.type === 'keydown') { e._handled = true; toggleGridView(); }
      return false;
    }

    // Cmd+Left/Right go to the start or end of the line, as in other Mac
    // terminals (Ctrl+A / Ctrl+E). Off the Mac, Ctrl+Left/Right stays xterm's
    // word jump. Only the grid keeps them for moving between cards.
    if (isLineJumpKey(e) && !gridViewActive) {
      e._handled = true;
      if (!isMac) return true;
      if (e.type === 'keydown') window.api.sendInput(getSessionId(), e.key === 'ArrowLeft' ? '\x01' : '\x05');
      return false;
    }

    // Session navigation: Cmd+Shift+[/], Cmd+Up/Down (and Cmd+Arrow in the grid)
    if (isSessionNavKey(e)) {
      if (e.type === 'keydown') { e._handled = true; handleSessionNavKey(e); }
      return false;
    }

    // Shift+Enter → newline (kitty protocol CSI 13;2u) so Claude Code treats it as newline, not submit.
    if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.type === 'keydown') {
        window.api.sendInput(getSessionId(), '\x1b[13;2u');
      }
      return false;
    }

    // Ctrl+Enter → newline on Windows/Linux (matches PowerShell convention).
    // Send the same Shift+Enter kitty sequence that Claude Code recognizes as newline.
    if (!isMac && e.key === 'Enter' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
      if (e.type === 'keydown') {
        window.api.sendInput(getSessionId(), '\x1b[13;2u');
      }
      return false;
    }

    // On Windows/Linux, Ctrl+V is captured by xterm as a control character (0x16)
    // instead of triggering a paste. Return false to block xterm's key pipeline and
    // let Electron's Edit menu { role: 'paste' } handle the actual clipboard paste.
    if (!isMac && e.key === 'v' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
      return false;
    }

    // On Windows/Linux, Ctrl+C with a selection should copy instead of sending SIGINT.
    // When nothing is selected, Ctrl+C falls through to xterm (sends SIGINT as normal).
    if (!isMac && e.key === 'c' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
      if (terminal.hasSelection()) {
        if (e.type === 'keydown') {
          window.api.writeClipboard(terminal.getSelection());
        }
        return false;
      }
    }

    // Space → send directly on keydown (including key-repeat) to ensure reliable
    // delivery to the PTY. xterm.js's evaluateKeyboardEvent does not handle plain
    // Space in keydown (keyCode 32 < 48 threshold) and instead relies on the
    // deprecated 'keypress' event, which Electron/Chromium may not fire reliably
    // for key-repeat events. This fixes Claude Code's "Hold Space to record"
    // push-to-talk voice feature, which depends on rapid key-repeat characters
    // arriving at stdin to detect a held key.
    // Skips IME composition (isImeComposing): during Korean/Japanese/Chinese
    // composition, Space commits the pending syllable, so it must fall through
    // to xterm's composition helper instead of being sent raw.
    if (shouldSendSpaceDirectly(e)) {
      if (e.type === 'keydown') {
        e.preventDefault();
        window.api.sendInput(getSessionId(), ' ');
      }
      return false;
    }

    return true;
  });

  const textarea = container.querySelector('.xterm-helper-textarea');
  if (textarea) {
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.shiftKey || (!isMac && e.ctrlKey)) && !e.altKey && !e.metaKey) {
        e.preventDefault();
      }
    }, { capture: true });
  }
}

// Check whether a terminal is scrolled to the bottom using xterm's buffer API.
function isAtBottom(terminal) {
  const buf = terminal.buffer.active;
  return buf.viewportY >= buf.baseY;
}

// Fit terminal to container using exact proposed dimensions.
function safeFit(entry) {
  const dims = entry.fitAddon.proposeDimensions();
  if (dims && dims.cols > 1 && dims.rows > 1) {
    entry.terminal.resize(dims.cols, dims.rows);
  } else {
    entry.fitAddon.fit();
  }
}

// Measure the container's fitted dimensions before spawning a PTY so TUIs like
// agy start at the real terminal width instead of a hardcoded 120x30 fallback.
function measureTerminalDimensions(entry) {
  const el = entry?.element;
  if (!el || !entry.fitAddon) return null;
  const wasHidden = !el.classList.contains('visible') && getComputedStyle(el).display === 'none';
  let prevVisibility, prevDisplay;
  if (wasHidden) {
    prevVisibility = el.style.visibility;
    prevDisplay = el.style.display;
    el.style.visibility = 'hidden';
    el.style.display = 'block';
  }
  try {
    const dims = entry.fitAddon.proposeDimensions();
    if (dims && dims.cols > 10 && dims.rows > 2) {
      entry.terminal.resize(dims.cols, dims.rows);
      return { cols: dims.cols, rows: dims.rows };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (wasHidden) {
      el.style.display = prevDisplay;
      el.style.visibility = prevVisibility;
    }
  }
}

// Fit a terminal that just became visible (from display:none or reparent).
// Defers to requestAnimationFrame so the container has dimensions.
function fitAndScroll(entry) {
  const wasAtBottom = isAtBottom(entry.terminal);
  requestAnimationFrame(() => {
    // A session stopped between the call and this frame has no renderer left;
    // fitting or scrolling it then throws inside xterm.
    if (!entry.element?.isConnected) return;
    try {
      safeFit(entry);
      if (wasAtBottom) entry.terminal.scrollToBottom();
    } catch {}
  });
}

// --- Terminal write buffering ---
// Batch incoming terminal data to coalesce IPC chunks into fewer write() calls.
const ESC_SYNC_START = '\x1b[?2026h';
const ESC_SYNC_END = '\x1b[?2026l';
const SYNC_BUFFER_TIMEOUT = 500; // max ms to hold data waiting for sync end
const terminalWriteBuffers = new Map(); // sessionId → { chunks, syncDepth, rafId, timerId }

// A small, plain-text tail of each session's terminal survives a process/app
// restart. It is deliberately not a terminal serialization: replaying old
// cursor movement and alternate-screen escapes would let a stale TUI repaint
// over the newly resumed one. Plain text can be shown safely in grey, then an
// SGR reset hands color control back to live output.
const TERMINAL_HISTORY_KEY = 'terminalHistory.v1';
const TERMINAL_HISTORY_MAX_SESSIONS = 20;
const TERMINAL_HISTORY_MAX_LINES = 120;
const TERMINAL_HISTORY_MAX_CHARS = 48 * 1024;
const TERMINAL_HISTORY_SAVE_DELAY = 1200;
const PERSISTED_TERMINALS_KEY = 'persistedRawTerminals.v1';

/** Extract the visible buffer tail as plain text, joining wrapped rows. */
function terminalBufferText(buffer, maxLines = TERMINAL_HISTORY_MAX_LINES, maxChars = TERMINAL_HISTORY_MAX_CHARS) {
  if (!buffer || !Number.isFinite(buffer.length) || typeof buffer.getLine !== 'function') return '';
  const start = Math.max(0, buffer.length - Math.max(1, maxLines));
  const logical = [];
  for (let i = start; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line || typeof line.translateToString !== 'function') continue;
    const text = line.translateToString(true);
    if (line.isWrapped && logical.length) logical[logical.length - 1] += text;
    else logical.push(text);
  }
  while (logical.length && !logical[0].trim()) logical.shift();
  while (logical.length && !logical[logical.length - 1].trim()) logical.pop();
  let text = logical.join('\n');
  if (text.length > maxChars) {
    text = text.slice(-maxChars);
    const firstBreak = text.indexOf('\n');
    if (firstBreak >= 0) text = text.slice(firstBreak + 1);
  }
  return text;
}

/** Grey restored text followed by an explicit reset, so live output is normal. */
function restoredTerminalHistoryAnsi(text) {
  if (!text) return '';
  const safe = String(text).replace(/\x1b/g, '').replace(/\r?\n/g, '\r\n');
  return `\x1b[90m${safe}\x1b[0m\r\n\x1b[2;90m── restored terminal history ──\x1b[0m\r\n`;
}

function readTerminalHistoryStore() {
  try {
    const value = JSON.parse(localStorage.getItem(TERMINAL_HISTORY_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function writeTerminalHistoryStore(store) {
  try { localStorage.setItem(TERMINAL_HISTORY_KEY, JSON.stringify(store)); } catch {}
}

/** Remove retained scrollback and cancel a delayed save for this session. */
function forgetTerminalHistory(sessionId) {
  if (!sessionId) return;
  if (typeof openSessions !== 'undefined') {
    const entry = openSessions.get(sessionId);
    if (entry) {
      clearTimeout(entry.historySaveTimer);
      entry.historySaveTimer = null;
    }
  }
  const store = readTerminalHistoryStore();
  if (!Object.prototype.hasOwnProperty.call(store, sessionId)) return;
  delete store[sessionId];
  writeTerminalHistoryStore(store);
}

function saveTerminalHistory(entry) {
  if (!entry) return;
  clearTimeout(entry.historySaveTimer);
  entry.historySaveTimer = null;
  const sessionId = entry.session?.sessionId;
  if (entry.session?.archived) {
    forgetTerminalHistory(sessionId);
    return;
  }
  const text = terminalBufferText(entry.terminal?.buffer?.active);
  if (!sessionId || !text) return;
  const store = readTerminalHistoryStore();
  store[sessionId] = { text, savedAt: Date.now() };
  const keep = Object.entries(store)
    .sort((a, b) => Number(b[1]?.savedAt || 0) - Number(a[1]?.savedAt || 0))
    .slice(0, TERMINAL_HISTORY_MAX_SESSIONS);
  writeTerminalHistoryStore(Object.fromEntries(keep));
}

function scheduleTerminalHistorySave(entry) {
  if (!entry) return;
  if (entry.session?.archived) {
    forgetTerminalHistory(entry.session.sessionId);
    return;
  }
  clearTimeout(entry.historySaveTimer);
  entry.historySaveTimer = setTimeout(() => saveTerminalHistory(entry), TERMINAL_HISTORY_SAVE_DELAY);
}

function restoreTerminalHistory(entry) {
  if (!entry) return;
  // A renderer reload reattaches to a still-live main-process PTY, whose own
  // buffer is replayed in full. Only add the persisted tail when a new PTY is
  // about to resume the session, otherwise the same output appears twice.
  if (activePtyIds.has(entry.session.sessionId)) return;
  const saved = readTerminalHistoryStore()[entry.session.sessionId];
  if (!saved?.text) return;
  entry.terminal.write(restoredTerminalHistoryAnsi(saved.text));
  entry.historyRestored = true;
}

/** The durable subset needed to reopen a raw shell after the app exits. */
function persistedTerminalRecord(session) {
  if (!session || session.type !== 'terminal' || !session.sessionId || !session.projectPath) return null;
  return {
    sessionId: String(session.sessionId),
    summary: 'Terminal',
    firstPrompt: '',
    projectPath: String(session.projectPath),
    projectId: session.projectId ? String(session.projectId) : null,
    trackId: session.trackId ? String(session.trackId) : null,
    formerTrackName: session.formerTrackName || null,
    name: null,
    starred: 0,
    archived: 0,
    messageCount: 0,
    modified: session.modified || new Date().toISOString(),
    created: session.created || session.modified || new Date().toISOString(),
    type: 'terminal',
  };
}

function parsePersistedTerminalSessions(raw) {
  let rows;
  try { rows = JSON.parse(raw || '[]'); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  const sessions = [];
  for (const row of rows) {
    const session = persistedTerminalRecord(row);
    if (!session || seen.has(session.sessionId)) continue;
    seen.add(session.sessionId);
    sessions.push(session);
  }
  return sessions;
}

function persistedTerminalSessions() {
  try { return parsePersistedTerminalSessions(localStorage.getItem(PERSISTED_TERMINALS_KEY)); }
  catch { return []; }
}

function writePersistedTerminalSessions(sessions) {
  try { localStorage.setItem(PERSISTED_TERMINALS_KEY, JSON.stringify(sessions)); } catch {}
}

function persistTerminalSession(session) {
  const record = persistedTerminalRecord(session);
  if (!record) return;
  const sessions = persistedTerminalSessions().filter(item => item.sessionId !== record.sessionId);
  sessions.push(record);
  writePersistedTerminalSessions(sessions);
}

function forgetPersistedTerminalSession(sessionId) {
  if (!sessionId) return;
  const sessions = persistedTerminalSessions();
  const kept = sessions.filter(session => session.sessionId !== sessionId);
  if (kept.length !== sessions.length) writePersistedTerminalSessions(kept);
}

/** Move early output saved under a temporary Codex/fork id to its real id. */
function rekeyTerminalHistory(oldId, newId) {
  if (!oldId || !newId || oldId === newId) return;
  const store = readTerminalHistoryStore();
  if (!store[oldId]) return;
  if (!store[newId] || Number(store[oldId].savedAt || 0) > Number(store[newId].savedAt || 0)) {
    store[newId] = store[oldId];
  }
  delete store[oldId];
  writeTerminalHistoryStore(store);
}

function flushTerminalBuffer(sessionId) {
  const buf = terminalWriteBuffers.get(sessionId);
  if (!buf) return;
  clearTimeout(buf.timerId);
  cancelAnimationFrame(buf.rafId);
  terminalWriteBuffers.delete(sessionId);

  const entry = openSessions.get(sessionId);
  if (!entry) return;

  const data = buf.chunks.join('');
  const wasAtBottom = isAtBottom(entry.terminal);
  const savedViewportY = entry.terminal.buffer.active.viewportY;
  entry.terminal.write(data, () => {
    scheduleTerminalHistorySave(entry);
    if (sessionId !== activeSessionId) return;
    if (wasAtBottom) {
      entry.terminal.scrollToBottom();
    } else {
      // Restore scroll position so redraws don't yank the user away
      entry.terminal.scrollLines(savedViewportY - entry.terminal.buffer.active.viewportY);
    }
  });
}

function scheduleFlush(sessionId, buf) {
  cancelAnimationFrame(buf.rafId);
  buf.rafId = requestAnimationFrame(() => flushTerminalBuffer(sessionId));
}

// --- Terminal lifecycle helpers ---

// Create an xterm instance, wire up IPC, and register in openSessions.
// Returns the entry. Does NOT make it visible or fit it — call showSession() for that.
function createTerminalEntry(session) {
  const { sessionId } = session;
  const container = document.createElement('div');
  container.className = 'terminal-container';
  terminalsEl.appendChild(container);

  const linkTooltip = TerminalFileLinks.createTooltip(container);
  const linkActions = {
    getContext: () => ({
      cwd: entry.cwd || entry.session.projectPath,
      projectRoot: typeof projectForSession === 'function' ? projectForSession(entry.session)?.project.root : null,
    }),
    resolve: references => window.api.resolveTerminalFiles(references, linkActions.getContext()),
    chooseFile: (event, choices, open) => {
      const position = { x: event?.clientX || 20, y: event?.clientY || 20 };
      const menu = showContextMenu([
        { head: 'Open relative file from…' },
        ...choices.map(choice => ({ label: choice.label, hint: TerminalFileLinks.formatTarget(choice), onClick: () => open(choice) })),
      ], position);
      menu.classList.add('terminal-file-choices');
      menu.querySelectorAll('.ctx-item').forEach((row, index) => {
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.title = TerminalFileLinks.formatTarget(choices[index]);
        row.onkeydown = e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); row.click(); }
        };
      });
      placeMenu(menu, position);
      menu.querySelector('.ctx-item')?.focus();
    },
    showTooltip: linkTooltip.show,
    hideTooltip: linkTooltip.hide,
    openFile: (...args) => openFileInPanel(...args),
    openExternal: uri => window.api.openExternal(uri),
  };
  // Read the entry at click time: Codex replaces a provisional session ID
  // after launch, and a fork can re-key an existing terminal too.
  const linkHandler = TerminalFileLinks.createLinkHandler({ getSession: () => entry.session, ...linkActions });
  const activateLink = (event, uri) => linkHandler.activate(event, uri)
    .catch(err => console.warn('[terminal] Could not open link:', err));

  const terminal = new Terminal({
    fontSize: 12,
    fontFamily: "'SF Mono', 'Fira Code', 'Cascadia Code', Menlo, monospace",
    theme: TERMINAL_THEME,
    cursorBlink: false,
    scrollback: 10000,
    // Leave bare LF untouched for agy's raw-mode TUI so vertical cursor moves
    // don't snap back to column 0.
    convertEol: session.runtime !== 'agy',
    allowProposedApi: true,
    // A TUI that turns on full mouse tracking (CSI ?1003h) makes xterm forward every
    // drag to the application, so normal text selection is dead. Terminal.app and
    // iTerm2 let you hold Option to override that; xterm.js requires opting in.
    // Without this, selecting (and therefore copying) inside such a session is
    // impossible on macOS and Cmd+C silently leaves the previous clipboard contents
    // in place. Windows/Linux get the same escape hatch via Shift, which needs no flag.
    macOptionClickForcesSelection: true,
    linkHandler: {
      activate: activateLink,
      hover: linkHandler.hover,
      leave: linkHandler.leave,
      allowNonHttpProtocols: true,
    },
  });

  // OSC 52 — let the program inside the terminal set the system clipboard (this is how
  // Claude Code copies). xterm doesn't wire this up itself, so we do.
  // Route through the main process — see writeClipboard — because the renderer clipboard
  // is unreliable on Wayland.
  terminal.parser.registerOscHandler(52, (payload) => {
    let text;
    try {
      text = decodeOsc52Payload(payload);
    } catch {
      return false;
    }
    // null = read-back query or empty payload: consumed, and deliberately not
    // answered. See decodeOsc52Payload.
    if (text === null) return true;
    window.api.writeClipboard(text).catch(() => {});
    return true;
  });

  const fitAddon = new FitAddon.FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(new WebLinksAddon.WebLinksAddon(activateLink, { hover: linkHandler.hover, leave: linkHandler.leave }));
  const searchAddon = new SearchAddon.SearchAddon();
  terminal.loadAddon(searchAddon);
  terminal.loadAddon(new UnicodeGraphemesAddon.UnicodeGraphemesAddon());
  terminal.unicode.activeVersion = '15';
  terminal.open(container);
  container.style.backgroundColor = TERMINAL_THEME.background;

  // GPU-accelerated rendering via WebGL — drops renderer+compositor CPU ~50-70%.
  // Must be loaded after terminal.open() (needs attached DOM). Fails silently on
  // machines without WebGL support; xterm falls back to the default DOM renderer.
  try {
    const webglAddon = new WebglAddon.WebglAddon();
    webglAddon.onContextLoss(() => webglAddon.dispose());
    terminal.loadAddon(webglAddon);
  } catch (e) {
    console.warn('[terminal] WebGL addon failed, falling back to DOM renderer', e);
  }

  // --- Terminal search bar (Cmd/Ctrl+F) ---
  const searchBar = document.createElement('div');
  searchBar.className = 'terminal-search-bar';
  searchBar.style.display = 'none';
  searchBar.innerHTML = `
    <input type="text" class="terminal-search-input" placeholder="Find..." />
    <span class="terminal-search-count"></span>
    <button class="terminal-search-prev" title="Previous (Shift+Enter)">&#x25B2;</button>
    <button class="terminal-search-next" title="Next (Enter)">&#x25BC;</button>
    <button class="terminal-search-close" title="Close (Escape)">&times;</button>
  `;
  container.appendChild(searchBar);
  const searchInput = searchBar.querySelector('.terminal-search-input');
  const searchCount = searchBar.querySelector('.terminal-search-count');
  const searchOpts = { decorations: { matchBackground: '#515C6A', activeMatchBackground: '#EAA549', matchOverviewRuler: '#515C6A', activeMatchColorOverviewRuler: '#EAA549' } };

  function openSearchBar() {
    searchBar.style.display = 'flex';
    searchInput.focus();
    const sel = terminal.getSelection();
    if (sel) { searchInput.value = sel; searchAddon.findNext(sel, searchOpts); }
  }
  function closeSearchBar() {
    searchBar.style.display = 'none';
    searchAddon.clearDecorations();
    searchInput.value = '';
    searchCount.textContent = '';
    terminal.focus();
  }
  searchInput.addEventListener('input', () => {
    const q = searchInput.value;
    if (q) { searchAddon.findNext(q, searchOpts); } else { searchAddon.clearDecorations(); searchCount.textContent = ''; }
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeSearchBar(); e.preventDefault(); }
    else if (e.key === 'Enter' && e.shiftKey) { searchAddon.findPrevious(searchInput.value, searchOpts); e.preventDefault(); }
    else if (e.key === 'Enter') { searchAddon.findNext(searchInput.value, searchOpts); e.preventDefault(); }
  });
  searchBar.querySelector('.terminal-search-next').addEventListener('click', () => searchAddon.findNext(searchInput.value, searchOpts));
  searchBar.querySelector('.terminal-search-prev').addEventListener('click', () => searchAddon.findPrevious(searchInput.value, searchOpts));
  searchBar.querySelector('.terminal-search-close').addEventListener('click', closeSearchBar);

  const entry = { terminal, element: container, fitAddon, searchAddon, openSearchBar, closeSearchBar, session, closed: false };
  // OSC 7 is emitted by shells with directory reporting enabled. Otherwise
  // the session's launch folder remains the best known working directory.
  const cwdRegistration = terminal.parser.registerOscHandler(7, value => {
    try {
      const url = new URL(value);
      if (url.protocol !== 'file:') return false;
      const cwd = decodeURIComponent(url.pathname);
      if (cwd.startsWith('/') && !/[\x00-\x1f\x7f]/.test(cwd)) entry.cwd = cwd.replace(/^\/([a-z]:[/\\])/i, '$1');
    } catch {}
    return true;
  });
  openSessions.set(sessionId, entry);
  // OSC 8 and web links retain precedence over detected filesystem paths.
  const fileLinks = TerminalFileLinks.createFileLinkProvider(terminal, {
    getSession: () => entry.session, ...linkActions,
  });
  const fileLinkRegistration = terminal.registerLinkProvider(fileLinks);
  const linkScroll = terminal.onScroll(linkHandler.leave);
  const linkResize = terminal.onResize(linkHandler.leave);
  container.addEventListener('mouseleave', linkHandler.leave);
  container.addEventListener('wheel', linkHandler.leave, { passive: true });
  window.addEventListener('blur', linkHandler.leave);
  terminal.loadAddon({
    activate() {},
    dispose() {
      fileLinks.dispose(); fileLinkRegistration.dispose(); cwdRegistration.dispose();
      linkScroll.dispose(); linkResize.dispose();
      container.removeEventListener('mouseleave', linkHandler.leave);
      container.removeEventListener('wheel', linkHandler.leave);
      window.removeEventListener('blur', linkHandler.leave);
      linkHandler.dispose(); linkTooltip.dispose();
    },
  });
  restoreTerminalHistory(entry);

  // Wire up IPC (use entry.session.sessionId so fork re-keying works)
  terminal.onData(data => {
    if (data === '\x1b[I' || data === '\x1b[O') return;
    window.api.sendInput(entry.session.sessionId, data);
  });
  setupTerminalKeyBindings(terminal, container, () => entry.session.sessionId, { onFind: openSearchBar });
  setupDragAndDrop(container, () => entry.session.sessionId);
  terminal.onResize(({ cols, rows }) => {
    window.api.resizeTerminal(entry.session.sessionId, cols, rows);
  });
  terminal.onTitleChange(title => {
    entry.ptyTitle = title;
    if (activeSessionId === entry.session.sessionId) updatePtyTitle();
  });
  return entry;
}

// Did the user end this session, or did it die on its own? An exit the user
// asked for tears the session down; anything else keeps the terminal mounted
// behind an exit banner so the error output stays readable.
//
// `userStopped` covers the UI stop button (main marks the kill as requested).
// A clean code-0 exit with no signal covers `/exit` and ctrl-D. Everything
// else — a non-zero code, or a signal we didn't send (SIGSEGV, an OOM kill) —
// is a death. The exit code alone can't decide this: node-pty reports a
// signal kill as code 0, so the stop button would look exactly like a crash.
function wasIntentionalExit({ exitCode, signal, userStopped }) {
  if (userStopped) return true;
  return exitCode === 0 && !signal;
}

// Clean up a closed session entry (dispose terminal, remove DOM, remove from maps).
function destroySession(sessionId, { forgetPersisted = true, preserveHistory = false } = {}) {
  const entry = openSessions.get(sessionId);
  const session = entry?.session || sessionMap.get(sessionId);
  if (preserveHistory) {
    if (entry) saveTerminalHistory(entry);
  } else {
    forgetTerminalHistory(sessionId);
  }
  if (forgetPersisted && session?.type === 'terminal') forgetPersistedTerminalSession(sessionId);
  if (!entry) return;
  window.api.closeTerminal(sessionId);
  entry.terminal.dispose();
  entry.element.remove();
  openSessions.delete(sessionId);
  if (typeof forgetProjectSessionState === 'function') forgetProjectSessionState(sessionId);
  const card = gridCards.get(sessionId);
  if (card) { card.remove(); gridCards.delete(sessionId); }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    for (const entry of openSessions.values()) {
      saveTerminalHistory(entry);
      if (entry.session?.type === 'terminal' && !entry.closed) persistTerminalSession(entry.session);
    }
  });
}

// Make a session visible in the current view mode (grid or single).
// Handles sidebar highlight, notifications, header, fit, and focus.
function showSession(sessionId) {
  const entry = openSessions.get(sessionId);
  const session = sessionMap.get(sessionId) || (entry && entry.session);
  if (typeof leaveTaskLogView === 'function') leaveTaskLogView();

  // Update sidebar active state
  document.querySelectorAll('.session-item.active').forEach(el => el.classList.remove('active'));
  const item = document.querySelector(`[data-session-id="${sessionId}"]`);
  if (item) item.classList.add('active');
  setActiveSession(sessionId);
  clearNotifications(sessionId);

  if (gridViewActive) {
    // Ensure grid layout is set up (e.g. on first session after startup restore)
    if (!terminalsEl.classList.contains('grid-layout')) {
      showGridView();
    }
    if (entry && gridCards.has(sessionId)) {
      // Already in grid — just focus it
      focusGridCard(sessionId);
    } else if (entry) {
      // New entry not yet in grid — wrap and focus
      wrapInGridCard(sessionId);
      fitAndScroll(entry);
      requestAnimationFrame(() => focusGridCard(sessionId));
      gridViewerCount.textContent = gridCards.size + ' session' + (gridCards.size !== 1 ? 's' : '');
    }
  } else {
    // Single terminal view
    document.querySelectorAll('.terminal-container').forEach(el => el.classList.remove('visible'));
    placeholder.style.display = 'none';
    hidePlanViewer();
    if (session) showTerminalHeader(session);
    if (entry) {
      entry.element.classList.add('visible');
      entry.terminal.focus();
      fitAndScroll(entry);
    }
  }
  // The Projects tab keeps the project around the terminal (projects-view.js).
  if (typeof onSessionShown === 'function') onSessionShown(sessionId);
}

function setupDragAndDrop(container, getSessionId) {
  let dragCounter = 0;
  container.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragCounter++;
    container.classList.add('drag-over');
  });
  container.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  container.addEventListener('dragleave', () => {
    dragCounter--;
    if (dragCounter <= 0) {
      dragCounter = 0;
      container.classList.remove('drag-over');
    }
  });
  container.addEventListener('drop', (e) => {
    e.preventDefault();
    dragCounter = 0;
    container.classList.remove('drag-over');
    const files = e.dataTransfer.files;
    if (!files.length) return;
    const paths = Array.from(files).map(f => shellEscape(window.api.getPathForFile(f)));
    window.api.sendInput(getSessionId(), paths.join(' '));
  });
}

// Expose pure key-handling predicates to Node for unit testing. No-op in the
// browser, where this file is loaded as a plain <script> and `module` is undefined.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    isImeComposing, shouldSendSpaceDirectly, decodeOsc52Payload, wasIntentionalExit,
    terminalBufferText, restoredTerminalHistoryAnsi,
    persistedTerminalRecord, parsePersistedTerminalSessions, forgetTerminalHistory,
  };
}
