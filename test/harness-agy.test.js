const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { DatabaseSync } = require('node:sqlite');

const agy = require('../harnesses/agy');
const { parseStatusReport, getHarness, harnessForFolder, readContextUsage } = require('../harnesses');
const { selectPendingLaunchMatches } = require('../session-launch');

const ID = 'c3f0c846-3f10-4d48-9f39-4260ce514536';
const ID_2 = '99999999-aaaa-bbbb-cccc-dddddddddddd';
const SUB_ID = '11111111-2222-3333-4444-555555555555';

function makeTranscript(entries) {
  return entries.map(e => JSON.stringify(e)).join('\n') + '\n';
}

function createSummariesDb(homeDir, rows) {
  const dbPath = path.join(homeDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL DEFAULT "[]",
      status TEXT NOT NULL DEFAULT "",
      source TEXT NOT NULL DEFAULT "",
      project_id TEXT NOT NULL DEFAULT "",
      agent_name TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      last_user_input_time DATETIME NOT NULL DEFAULT ""
    );
  `);
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, parent_conversation_id, nesting_depth, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(
      r.id,
      r.title ?? '',
      r.preview ?? '',
      r.stepCount ?? 2,
      r.lastModifiedTime ?? '2026-12-21 16:45:00+00:00',
      r.workspaceUris ?? JSON.stringify([pathToFileURL(r.cwd || '/Users/me/proj').href]),
      r.parentId ?? '',
      r.nestingDepth ?? 0,
      r.lastUserInputTime ?? '2026-12-21 16:44:01+00:00',
    );
  }
  db.close();
  return dbPath;
}

function withAgyHome(setup, fn) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fixture-'));
  const prev = process.env.ANTIGRAVITY_CLI_HOME;
  process.env.ANTIGRAVITY_CLI_HOME = homeDir;
  try {
    const brainDir = path.join(homeDir, 'brain');
    fs.mkdirSync(brainDir, { recursive: true });
    if (setup.rows) createSummariesDb(homeDir, setup.rows);
    const files = {};
    for (const [convId, entries] of Object.entries(setup.transcripts || {})) {
      const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const filePath = path.join(logsDir, 'transcript.jsonl');
      fs.writeFileSync(filePath, typeof entries === 'string' ? entries : makeTranscript(entries), 'utf8');
      files[convId] = filePath;
    }
    return fn({ homeDir, brainDir, files });
  } finally {
    if (prev === undefined) delete process.env.ANTIGRAVITY_CLI_HOME;
    else process.env.ANTIGRAVITY_CLI_HOME = prev;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}

test('registered in harness registry and routes agy/ folder keys', () => {
  assert.equal(getHarness('agy'), agy);
  assert.equal(harnessForFolder('agy/' + ID), agy);
  assert.equal(agy.supportsFork, false);
});

test('parses transcript.jsonl + conversation_summaries.db into Switchboard session shape', () => {
  const cwd = path.resolve('/Users/me/my project');
  withAgyHome({
    rows: [{
      id: ID,
      title: 'Fix Parser Bug',
      cwd,
      lastUserInputTime: '2026-12-21 16:44:01.000+00:00',
    }],
    transcripts: {
      [ID]: [
        {
          step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
          created_at: '2026-12-21T16:44:01Z',
          content: '<USER_REQUEST>\nfix the parser\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
        },
        {
          step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
          created_at: '2026-12-21T16:44:02Z',
          thinking: 'secret chain of thought',
          tool_calls: [{ name: 'read_file', args: { Path: '"/Users/me/a.js"' } }],
        },
        {
          step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', exit_code: 0,
          created_at: '2026-12-21T16:44:03Z',
          content: 'huge tool output',
        },
        {
          step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
          created_at: '2026-12-21T16:44:05Z',
          content: 'Fixed the parser and verified tests.',
        },
      ],
    },
  }, ({ files }) => {
    const s = agy.readSessionFile(files[ID], 'agy/' + ID);
    assert.equal(s.sessionId, ID);
    assert.equal(s.projectPath, cwd);
    assert.equal(s.runtime, 'agy');
    assert.equal(s.summary, 'fix the parser');
    assert.equal(s.aiTitle, 'Fix Parser Bug');
    assert.equal(s.messageCount, 2);
    assert.equal(s.created, '2026-12-21T16:44:01Z');
    assert.equal(s.modified, '2026-12-21T16:44:05Z');
    assert.ok(s.textContent.includes('fix the parser'));
    assert.ok(s.textContent.includes('Fixed the parser'));
    assert.ok(!s.textContent.includes('secret chain of thought'));
    assert.ok(!s.textContent.includes('huge tool output'));
    assert.ok(!s.textContent.includes('ADDITIONAL_METADATA'));
  });
});

test('subagent conversations are skipped', () => {
  withAgyHome({
    rows: [
      { id: ID, title: 'Main', cwd: '/Users/me/proj' },
      { id: SUB_ID, title: 'Subagent', cwd: '/Users/me/proj', parentId: ID, nestingDepth: 1 },
    ],
    transcripts: {
      [SUB_ID]: [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T16:44:01Z', content: '<USER_REQUEST>\nsubtask\n</USER_REQUEST>' },
      ],
    },
  }, ({ files }) => {
    assert.equal(agy.readSessionFile(files[SUB_ID], 'agy/' + SUB_ID), null);
  });
});

test('layout helpers list folders, transcripts, watch events, and session ids', () => {
  withAgyHome({
    rows: [{ id: ID, title: 'T', cwd: '/Users/me/proj' }],
    transcripts: {
      [ID]: [{ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T16:44:01Z', content: 'hi' }],
    },
  }, ({ files }) => {
    assert.equal(agy.available(), true);
    assert.deepEqual(agy.listFolders(), ['agy/' + ID]);
    const dir = agy.folderPath(ID);
    assert.deepEqual(agy.listTranscripts(dir), [files[ID]]);
    assert.equal(agy.sessionIdFromPath(files[ID]), ID);
    assert.equal(agy.sessionIdFromPath(path.join(dir, 'transcript_full.jsonl')), null);
    assert.equal(agy.transcriptPath({ sessionId: ID }), files[ID]);
    assert.equal(agy.folderFromWatchEvent(`${ID}/.system_generated/logs/transcript.jsonl`), 'agy/' + ID);
    assert.equal(agy.folderFromWatchEvent(`${ID}/.system_generated/logs/transcript_full.jsonl`), null);
    assert.equal(agy.folderFromWatchEvent('not-a-uuid/.system_generated/logs/transcript.jsonl'), null);
  });
});

test('readSessionTitles reads titles from conversation_summaries.db', () => {
  withAgyHome({
    rows: [{ id: ID, title: 'Renamed Title', cwd: '/Users/me/proj' }],
    transcripts: {},
  }, () => {
    const titles = agy.readSessionTitles();
    assert.ok(titles instanceof Map);
    assert.equal(titles.get(ID), 'Renamed Title');
  });
});

test('toViewerEntries maps user prompts, thinking, tool calls, and paired tool results', () => {
  const entries = agy.toViewerEntries([
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T16:44:01Z', content: '<USER_REQUEST>\nhello\n</USER_REQUEST>' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-21T16:44:02Z',
      thinking: 'let me check',
      content: 'Checking now',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls -la"', WaitMsBeforeAsync: '5000' } }],
    },
    { step_index: 2, type: 'GENERIC', created_at: '2026-12-21T16:44:03Z', exit_code: 0, content: 'file1\nfile2' },
  ]);

  assert.equal(entries.length, 3);
  assert.equal(entries[0].type, 'user');
  assert.equal(entries[0].message.content[0].text, 'hello');

  assert.equal(entries[1].type, 'assistant');
  assert.equal(entries[1].message.content[0].type, 'thinking');
  assert.equal(entries[1].message.content[1].text, 'Checking now');
  assert.equal(entries[1].message.content[2].type, 'tool_use');
  assert.equal(entries[1].message.content[2].name, 'run_command');
  assert.equal(entries[1].message.content[2].input.CommandLine, 'ls -la');
  assert.equal(entries[1].message.content[2].input.WaitMsBeforeAsync, 5000);

  assert.equal(entries[2].type, 'user');
  assert.equal(entries[2].message.content[0].type, 'tool_result');
  assert.equal(entries[2].message.content[0].tool_use_id, entries[1].message.content[2].id);
  assert.equal(entries[2].message.content[0].content, 'file1\nfile2');
  assert.equal(entries[2].message.content[0].is_error, false);
});

test('new-session detection matches by workspace and spawn timestamp', () => {
  const cwd = path.resolve('/Users/me/proj');
  const now = Date.parse('2026-12-21T16:44:05Z');
  withAgyHome({
    rows: [{ id: ID, title: 'New', cwd, lastUserInputTime: '2026-12-21 16:44:06+00:00' }],
    transcripts: {
      [ID]: [{ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T16:44:06Z', content: 'hi' }],
    },
  }, ({ files }) => {
    assert.equal(agy.needsIdDetection({ isNew: true }), true);
    assert.equal(agy.needsIdDetection({ isNew: false }), false);
    const signals = agy.readLaunchSignals(files[ID]);
    assert.equal(agy.matchesLaunch(signals, { projectPath: cwd, spawnedAt: now }), true);
    assert.equal(agy.matchesLaunch(signals, { projectPath: '/Users/me/other', spawnedAt: now }), false);
    assert.equal(agy.matchesLaunch(signals, { projectPath: cwd, spawnedAt: now + 60_000 }), false);
  });
});

test('new-session detection does not latch onto an older chat that received a fresh prompt', () => {
  const cwd = path.resolve('/Users/me/proj');
  const spawnedAt = Date.parse('2026-12-21T16:50:00Z');
  withAgyHome({
    // Conversation started 10 minutes before spawn, but got a new message 1s after spawn.
    rows: [{ id: ID, title: 'Older chat', cwd, lastUserInputTime: '2026-12-21 16:50:01+00:00' }],
    transcripts: {
      [ID]: [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T16:40:00Z', content: 'original prompt' },
        { step_index: 5, type: 'USER_INPUT', created_at: '2026-12-21T16:50:01Z', content: 'follow-up prompt' },
      ],
    },
  }, ({ files }) => {
    const signals = agy.readLaunchSignals(files[ID]);
    assert.equal(signals.startedAt, '2026-12-21T16:40:00Z');
    assert.equal(agy.matchesLaunch(signals, { projectPath: cwd, spawnedAt }), false);
  });
});

test('two waiting agy tabs in the same folder never swap conversations when using --log-file', () => {
  const cwd = path.resolve('/Users/me/proj');
  const spawnedAt = Date.parse('2026-12-21T16:50:00Z');
  withAgyHome({
    rows: [
      { id: ID, title: 'Tab 2 chat', cwd, lastUserInputTime: '2026-12-21 16:50:02+00:00' },
      { id: ID_2, title: 'Tab 1 chat', cwd, lastUserInputTime: '2026-12-21 16:50:10+00:00' },
    ],
    transcripts: {
      [ID]: [{ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T16:50:02Z', content: 'from tab 2' }],
      [ID_2]: [{ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T16:50:10Z', content: 'from tab 1' }],
    },
  }, ({ homeDir, files }) => {
    const log1 = path.join(homeDir, 'tab1.log');
    const log2 = path.join(homeDir, 'tab2.log');
    // Tab 1 is still idle at the prompt; Tab 2 sent a message (shared --server style client log).
    fs.writeFileSync(log1, 'I1221 16:50:00.100 1 manager.go:1485] Full redraw completed (RerenderAll) for conversation  (epoch 0)\n');
    fs.writeFileSync(log2,
      `I1221 16:50:02.100 2 conversation_manager.go:1973] Streaming conversation ${ID}\n` +
      `I1221 16:50:02.101 2 conversation_manager.go:1662] Forwarding user message to conversation ${ID} (items=1, media=0)\n`);

    const tab1 = { runtime: 'agy', pendingLaunch: { projectPath: cwd, spawnedAt, logFile: log1 } };
    const tab2 = { runtime: 'agy', pendingLaunch: { projectPath: cwd, spawnedAt: spawnedAt + 100, logFile: log2 } };

    // First prompt comes from tab 2 — must bind to tab 2, NOT tab 1.
    const firstPass = selectPendingLaunchMatches(
      [['temp-1', tab1], ['temp-2', tab2]],
      [files[ID]],
      getHarness,
    );
    assert.equal(firstPass.length, 1);
    assert.equal(firstPass[0].tempId, 'temp-2');
    assert.equal(firstPass[0].realId, ID);
    tab2.realSessionId = ID;
    tab2.pendingLaunch = null;

    // External conversation in the same folder never appears in tab1's log — tab 1 must NOT steal it.
    const externalPass = selectPendingLaunchMatches(
      [['temp-1', tab1]],
      [files[ID_2]],
      getHarness,
    );
    assert.equal(externalPass.length, 0);

    // Later, tab 1 sends its own prompt (embedded server log line).
    fs.appendFileSync(log1, `I1221 16:50:10.100 1 server.go:1579] Created conversation ${ID_2} (backend=BACKEND_TYPE_UNSPECIFIED)\n`);
    const secondPass = selectPendingLaunchMatches(
      [['temp-1', tab1]],
      [files[ID_2]],
      getHarness,
    );
    assert.equal(secondPass.length, 1);
    assert.equal(secondPass[0].tempId, 'temp-1');
    assert.equal(secondPass[0].realId, ID_2);
  });
});

test('buildLaunchArgs builds valid agy argv and ignores foreign options', () => {
  assert.deepEqual(
    agy.buildLaunchArgs({ sessionId: ID, isNew: false, options: {} }),
    ['--conversation', ID],
  );
  assert.deepEqual(
    agy.buildLaunchArgs({
      sessionId: 'temp',
      isNew: true,
      options: {
        agyMode: 'auto',
        agyModel: 'pro',
        agyEffort: 'high',
        agySandbox: true,
        addDirs: '/a, /b',
        initialPrompt: 'fix tests',
        // Claude/Codex options must be ignored:
        permissionMode: 'plan',
        codexSandbox: 'workspace-write',
        worktree: true,
      },
    }),
    ['--add-dir', '/a', '--add-dir', '/b', '--mode', 'auto', '--sandbox', '--model', 'pro', '--effort', 'high', '--prompt-interactive', 'fix tests'],
  );
  assert.deepEqual(
    agy.buildLaunchArgs({
      sessionId: ID,
      isNew: false,
      options: { dangerouslySkipPermissions: true, agyMode: 'plan', agyEffort: 'invalid-level', logFile: '/tmp/ignored.log' },
    }),
    ['--conversation', ID, '--dangerously-skip-permissions'],
  );
  assert.deepEqual(
    agy.buildLaunchArgs({
      sessionId: 'temp',
      isNew: true,
      options: { logFile: '/tmp/switchboard-agy-temp.log' },
    }),
    ['--log-file', '/tmp/switchboard-agy-temp.log'],
  );
});

test('parseStatusReport parses OSC 7501 Program Status Protocol payloads', () => {
  const working = parseStatusReport('state=working:app=agy:progress=42');
  assert.equal(working.state, 'busy');
  assert.equal(working.app, 'agy');

  const titleB64 = Buffer.from('Approve shell command').toString('base64');
  const msgB64 = Buffer.from('Run npm test?').toString('base64');
  const blocked = parseStatusReport(`state=blocked:kind=permission:title=${titleB64}:msg=${msgB64}`);
  assert.equal(blocked.state, 'attention');
  assert.equal(blocked.kind, 'permission');
  assert.equal(blocked.title, 'Approve shell command');
  assert.equal(blocked.message, 'Run npm test?');

  assert.equal(parseStatusReport('state=done').state, 'idle');
  assert.equal(parseStatusReport('state=idle').state, 'idle');
  assert.equal(parseStatusReport('state=error').state, 'idle');
  assert.equal(parseStatusReport('?'), null);
});

test('readContextUsage reads latest context tokens and window across agy, claude, and codex', () => {
  withAgyHome({
    rows: [{ id: ID, title: 'Ctx', cwd: '/Users/me/proj' }],
    transcripts: {
      [ID]: [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T16:44:01Z', content: 'hi' },
        { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 13000, cache_read_tokens: 0, output_tokens: 400 },
        { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 3000, cache_read_tokens: 475000, output_tokens: 500 },
      ],
    },
  }, ({ homeDir, files }) => {
    const agyCtx = readContextUsage({ runtime: 'agy', sessionId: ID, sessionFile: files[ID] });
    assert.deepEqual(agyCtx, { contextTokens: 478000, contextWindow: 1_000_000, percent: 48, model: 'gemini-4-neon-high' });

    const claudeFile = path.join(homeDir, 'claude.jsonl');
    fs.writeFileSync(claudeFile, JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_creation_input_tokens: 990, cache_read_input_tokens: 311000 } },
    }) + '\n');
    const claudeCtx = readContextUsage({ runtime: 'claude', sessionId: 'c1', sessionFile: claudeFile });
    assert.deepEqual(claudeCtx, { contextTokens: 312000, contextWindow: 1_000_000, percent: 31, model: 'claude-opus-5-5' });

    const codexFile = path.join(homeDir, 'rollout.jsonl');
    fs.writeFileSync(codexFile, JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 190000, cached_input_tokens: 185000 }, model_context_window: 475000 } },
    }) + '\n');
    const codexCtx = readContextUsage({ runtime: 'codex', sessionId: 'x1', sessionFile: codexFile });
    assert.deepEqual(codexCtx, { contextTokens: 190000, contextWindow: 475000, percent: 40, model: '' });
  });
});
