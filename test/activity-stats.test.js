const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  toLocalDateKey,
  parseCodexTranscriptStats,
  parseAgyTranscriptStats,
  collectHarnessStats,
  mergeActivityStats,
} = require('../activity-stats');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

test('parseCodexTranscriptStats counts messages, tool calls, and deduplicated token deltas', () => {
  const dir = mkTmpDir('sb-codex-stats-');
  const file = path.join(dir, 'rollout-2026-12-20T15-00-00-11111111-1111-1111-1111-111111111111.jsonl');
  const ts1 = '2026-12-20T15:00:00.000Z';
  const ts2 = '2026-12-20T15:05:00.000Z';
  const date = toLocalDateKey(ts1);

  writeJsonl(file, [
    { timestamp: ts1, type: 'session_meta', payload: { timestamp: ts1, cwd: '/tmp/proj' } },
    { timestamp: ts1, type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    // Injected context should not count as a user message
    { timestamp: ts1, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>foo</environment_context>' }] } },
    { timestamp: ts1, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the bug' }] } },
    { timestamp: ts1, type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec' } },
    { timestamp: ts1, type: 'response_item', payload: { type: 'function_call', name: 'read_file' } },
    { timestamp: ts1, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done!' }] } },
    // First token_count
    {
      timestamp: ts1, type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 100, total_tokens: 1100 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 },
        },
      },
    },
    // Exact duplicate token_count (older Codex emits duplicates) — must not double-count
    {
      timestamp: ts1, type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 100, total_tokens: 1100 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 },
        },
      },
    },
    // Second turn delta
    {
      timestamp: ts2, type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 2500, cached_input_tokens: 2000, cache_write_input_tokens: 0, output_tokens: 250, total_tokens: 2750 },
          last_token_usage: { input_tokens: 1500, cached_input_tokens: 1200, output_tokens: 150, total_tokens: 1650 },
        },
      },
    },
  ]);

  const parsed = parseCodexTranscriptStats(file);
  assert.equal(parsed.hasSession, true);
  assert.equal(parsed.startDate, date);
  assert.equal(parsed.totalMessages, 2);
  assert.equal(parsed.daily[date].messageCount, 2);
  assert.equal(parsed.daily[date].toolCallCount, 2);
  assert.equal(parsed.daily[date].tokensByModel['gpt-6.2-sol'], 2750);
  // Uncached input = 2500 - 2000 = 500, output = 250, cached = 2000
  assert.equal(parsed.modelUsage['gpt-6.2-sol'].inputTokens, 500);
  assert.equal(parsed.modelUsage['gpt-6.2-sol'].outputTokens, 250);
  assert.equal(parsed.modelUsage['gpt-6.2-sol'].cacheReadInputTokens, 2000);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseCodexTranscriptStats skips subagent rollouts', () => {
  const dir = mkTmpDir('sb-codex-sub-');
  const file = path.join(dir, 'rollout-2026-12-20T15-00-00-22222222-2222-2222-2222-222222222222.jsonl');
  writeJsonl(file, [
    { timestamp: '2026-12-20T15:00:00.000Z', type: 'session_meta', payload: { thread_source: 'subagent', parent_thread_id: 'parent-1' } },
    { timestamp: '2026-12-20T15:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
  ]);
  assert.deepEqual(parseCodexTranscriptStats(file), { hasSession: false });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseAgyTranscriptStats extracts messages, tool calls, and model tokens', () => {
  const dir = mkTmpDir('sb-agy-stats-');
  const file = path.join(dir, 'transcript.jsonl');
  const ts = '2026-12-21T16:44:01Z';
  const date = toLocalDateKey(ts);

  writeJsonl(file, [
    { step_index: 0, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\nhello world\n</USER_REQUEST>' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts,
      model: 'gemini-4-neon-high', input_tokens: 3000, cache_read_tokens: 10000, output_tokens: 400,
      content: '', tool_calls: [{ name: 'read_file' }, { name: 'run_command' }],
    },
    { step_index: 2, type: 'GENERIC', created_at: ts, content: 'tool result' },
    {
      step_index: 3, type: 'PLANNER_RESPONSE', created_at: ts,
      model: 'gemini-4-neon-high', input_tokens: 500, cache_read_tokens: 12000, output_tokens: 200,
      content: 'All done!',
    },
  ]);

  const parsed = parseAgyTranscriptStats(file);
  assert.equal(parsed.hasSession, true);
  assert.equal(parsed.startDate, date);
  assert.equal(parsed.totalMessages, 3);
  assert.equal(parsed.daily[date].messageCount, 3);
  assert.equal(parsed.daily[date].toolCallCount, 2);
  assert.equal(parsed.daily[date].tokensByModel['gemini-4-neon-high'], 3000 + 10000 + 400 + 500 + 12000 + 200);
  assert.equal(parsed.modelUsage['gemini-4-neon-high'].inputTokens, 3500);
  assert.equal(parsed.modelUsage['gemini-4-neon-high'].outputTokens, 600);
  assert.equal(parsed.modelUsage['gemini-4-neon-high'].cacheReadInputTokens, 22000);

  assert.deepEqual(parseAgyTranscriptStats(file, { isSubagent: true }), { hasSession: false });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('collectHarnessStats scans isolated Codex + Antigravity homes and persists cache', () => {
  const dir = mkTmpDir('sb-collect-stats-');
  const codexHome = path.join(dir, 'codex');
  const agyHome = path.join(dir, 'agy');
  const cachePath = path.join(dir, 'activity-stats-cache.json');
  const prevCodex = process.env.CODEX_HOME;
  const prevAgy = process.env.ANTIGRAVITY_CLI_HOME;

  try {
    process.env.CODEX_HOME = codexHome;
    process.env.ANTIGRAVITY_CLI_HOME = agyHome;

    const ts = '2026-12-21T16:00:00.000Z';
    const date = toLocalDateKey(ts);

    writeJsonl(
      path.join(codexHome, 'sessions/2026/12/21/rollout-2026-12-21T16-00-00-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl'),
      [
        { timestamp: ts, type: 'session_meta', payload: { timestamp: ts, cwd: '/tmp/a' } },
        { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6-luna' } },
        { timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
        { timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50, total_tokens: 450 } } } },
      ],
    );

    writeJsonl(
      path.join(agyHome, 'brain/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/.system_generated/logs/transcript.jsonl'),
      [
        { step_index: 0, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\nhey\n</USER_REQUEST>' },
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts, model: 'gemini-4-neon-high', input_tokens: 200, cache_read_tokens: 500, output_tokens: 80, content: 'hello' },
      ],
    );

    const first = collectHarnessStats({ codex: true, agy: true, cachePath });
    assert.equal(first.codex.totalSessions, 1);
    assert.equal(first.codex.totalMessages, 1);
    assert.equal(first.agy.totalSessions, 1);
    assert.equal(first.agy.totalMessages, 2);
    assert.equal(fs.existsSync(cachePath), true);

    // Repeat call hits persisted cache cleanly
    const second = collectHarnessStats({ codex: true, agy: true, cachePath });
    assert.deepEqual(second, first);

    const merged = mergeActivityStats({
      claude: {
        lastComputedDate: '2026-12-20',
        totalSessions: 10,
        totalMessages: 500,
        dailyActivity: [{ date, messageCount: 20, sessionCount: 2, toolCallCount: 5 }],
        dailyModelTokens: [{ date, tokensByModel: { 'claude-opus-5': 10000 } }],
        modelUsage: { 'claude-opus-5': { inputTokens: 1000, outputTokens: 2000 } },
      },
      codex: first.codex,
      agy: first.agy,
    });

    assert.equal(merged.totalSessions, 12);
    assert.equal(merged.totalMessages, 503);
    assert.equal(merged.dailyActivity.length, 1);
    assert.equal(merged.dailyActivity[0].messageCount, 23);
    assert.equal(merged.dailyActivity[0].sessionCount, 4);
    assert.equal(merged.dailyModelTokens[0].tokensByModel['claude-opus-5'], 10000);
    assert.equal(merged.dailyModelTokens[0].tokensByModel['gpt-6-luna'], 450);
    assert.equal(merged.dailyModelTokens[0].tokensByModel['gemini-4-neon-high'], 780);
    assert.deepEqual(merged.sources.map(s => s.id), ['claude', 'codex', 'agy']);
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    if (prevAgy === undefined) delete process.env.ANTIGRAVITY_CLI_HOME;
    else process.env.ANTIGRAVITY_CLI_HOME = prevAgy;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeActivityStats works with Codex/Antigravity only (no Claude cache)', () => {
  const merged = mergeActivityStats({
    claude: null,
    codex: {
      id: 'codex', label: 'Codex', totalSessions: 2, totalMessages: 12, lastDate: '2026-12-21',
      dailyActivity: [{ date: '2026-12-21', messageCount: 12, sessionCount: 2, toolCallCount: 3 }],
      dailyModelTokens: [{ date: '2026-12-21', tokensByModel: { 'gpt-6-luna': 900 } }],
      modelUsage: { 'gpt-6-luna': { inputTokens: 300, outputTokens: 100, cacheReadInputTokens: 500, cacheCreationInputTokens: 0 } },
    },
    agy: null,
  });
  assert.equal(merged.totalSessions, 2);
  assert.equal(merged.totalMessages, 12);
  assert.deepEqual(merged.sources.map(s => s.id), ['codex']);
  assert.equal(mergeActivityStats({ claude: null, codex: null, agy: null }), null);
});
