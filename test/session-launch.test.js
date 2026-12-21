const test = require('node:test');
const assert = require('node:assert/strict');

const { shouldStartFresh, shouldBlockArchivedSession, selectPendingLaunchMatches } = require('../session-launch');
const claude = require('../harnesses/claude');

test('a pre-seeded session resumes before the cache indexer sees it', () => {
  const startFresh = shouldStartFresh({
    isNew: false,
    isPlainTerminal: false,
    hasCachedSession: false,
    resumeExisting: true,
  });

  assert.equal(startFresh, false);
  assert.deepEqual(claude.buildLaunchArgs({
    sessionId: '627625e6-a53a-43d8-a0c2-c1b1cf4c9fed',
    isNew: startFresh,
  }), ['--resume', '627625e6-a53a-43d8-a0c2-c1b1cf4c9fed']);
});

test('an uncached ordinary session still starts fresh', () => {
  assert.equal(shouldStartFresh({
    isNew: false,
    isPlainTerminal: false,
    hasCachedSession: false,
    resumeExisting: false,
  }), true);
});

test('new-session requests always start fresh', () => {
  assert.equal(shouldStartFresh({
    isNew: true,
    isPlainTerminal: false,
    hasCachedSession: true,
    resumeExisting: true,
  }), true);
});

test('a cached existing session resumes normally', () => {
  assert.equal(shouldStartFresh({
    isNew: false,
    isPlainTerminal: false,
    hasCachedSession: true,
    resumeExisting: false,
  }), false);
});

test('an archived existing session is blocked until it is unarchived', () => {
  assert.equal(shouldBlockArchivedSession({
    isNew: false,
    isPlainTerminal: false,
    archived: 1,
  }), true);
  assert.equal(shouldBlockArchivedSession({
    isNew: false,
    isPlainTerminal: false,
    archived: 0,
  }), false);
});

test('archive metadata does not block new or plain terminal launches', () => {
  assert.equal(shouldBlockArchivedSession({
    isNew: true,
    isPlainTerminal: false,
    archived: 1,
  }), false);
  assert.equal(shouldBlockArchivedSession({
    isNew: false,
    isPlainTerminal: true,
    archived: 1,
  }), false);
});

test('selectPendingLaunchMatches refuses to guess when multiple waiting tabs match heuristically', () => {
  const fakeHarness = {
    id: 'fake',
    readLaunchSignals: () => ({ sessionId: 'real-1', cwd: '/proj', startedAt: '2026-12-21T16:50:02Z' }),
    matchesLaunch: (signals, pending) => signals.cwd === pending.projectPath,
    isExactLaunchMatch: (signals, pending) => pending.exactId === signals.sessionId,
  };
  const getHarness = () => fakeHarness;

  const tab1 = { runtime: 'fake', pendingLaunch: { projectPath: '/proj', spawnedAt: 1000 } };
  const tab2 = { runtime: 'fake', pendingLaunch: { projectPath: '/proj', spawnedAt: 2000 } };

  // Two heuristic matches → ambiguous, leave both waiting.
  assert.deepEqual(
    selectPendingLaunchMatches([['t1', tab1], ['t2', tab2]], ['/fake/1.jsonl'], getHarness),
    [],
  );

  // Single heuristic match → unambiguous, adopt it.
  const single = selectPendingLaunchMatches([['t1', tab1]], ['/fake/1.jsonl'], getHarness);
  assert.equal(single.length, 1);
  assert.equal(single[0].tempId, 't1');
  assert.equal(single[0].realId, 'real-1');

  // One exact match alongside another waiting heuristic tab → exact match wins.
  const exactTab = { runtime: 'fake', pendingLaunch: { projectPath: '/proj', spawnedAt: 2000, exactId: 'real-1' } };
  const resolved = selectPendingLaunchMatches([['t1', tab1], ['t2', exactTab]], ['/fake/1.jsonl'], getHarness);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].tempId, 't2');
  assert.equal(resolved[0].realId, 'real-1');

  // Two non-fork exact matches naming the same id (e.g. two agy logs) → refuse.
  const exactTab2 = { runtime: 'fake', pendingLaunch: { projectPath: '/proj', spawnedAt: 3000, exactId: 'real-1' } };
  assert.deepEqual(
    selectPendingLaunchMatches([['t1', exactTab], ['t2', exactTab2]], ['/fake/1.jsonl'], getHarness),
    [],
  );
});

test('selectPendingLaunchMatches leaves tied forks waiting instead of swapping them', () => {
  const t0 = Date.parse('2026-12-21T16:50:00Z');
  const signalsByFile = {
    '/f/fork1.jsonl': { sessionId: 'fork-1', forkedFrom: 'parent-1', startedAt: new Date(t0 + 1000).toISOString() },
    '/f/fork2.jsonl': { sessionId: 'fork-2', forkedFrom: 'parent-1', startedAt: new Date(t0 + 11000).toISOString() },
  };
  const forkHarness = {
    id: 'claude',
    readLaunchSignals: (filePath) => signalsByFile[filePath],
    matchesLaunch: (signals, pending) => claude.matchesLaunch(signals, pending),
    isExactLaunchMatch: (signals, pending) => claude.isExactLaunchMatch(signals, pending),
  };
  const getHarness = () => forkHarness;

  const f1 = { runtime: 'claude', pendingLaunch: { forkFrom: 'parent-1', spawnedAt: t0 } };
  const f2 = { runtime: 'claude', pendingLaunch: { forkFrom: 'parent-1', spawnedAt: t0 + 10000 } };

  // When the newer fork's transcript arrives first while the older fork is
  // still waiting, both qualify — refuse rather than binding fork-2 to f1.
  assert.deepEqual(
    selectPendingLaunchMatches([['temp-1', f1], ['temp-2', f2]], ['/f/fork2.jsonl'], getHarness),
    [],
  );

  // When the older fork's transcript arrives outside f2's skew window, only f1
  // qualifies, so f1 adopts fork-1 cleanly and then f2 adopts fork-2.
  const first = selectPendingLaunchMatches([['temp-1', f1], ['temp-2', f2]], ['/f/fork1.jsonl'], getHarness);
  assert.deepEqual(first.map(m => [m.tempId, m.realId]), [['temp-1', 'fork-1']]);
  f1.realSessionId = 'fork-1';
  f1.pendingLaunch = null;
  const second = selectPendingLaunchMatches([['temp-1', f1], ['temp-2', f2]], ['/f/fork2.jsonl'], getHarness);
  assert.deepEqual(second.map(m => [m.tempId, m.realId]), [['temp-2', 'fork-2']]);
});
