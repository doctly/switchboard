// Pure launch-state helpers shared by main and unit tests.

/**
 * Decide whether an open-terminal request should create a new CLI session.
 *
 * A caller may deliberately seed a transcript before the cache indexer has
 * seen it (the schedule creator does this to provide its welcome message).
 * Such a session must be resumed even when there is no cached row yet.
 */
function shouldStartFresh({ isNew, isPlainTerminal, hasCachedSession, resumeExisting }) {
  if (isNew) return true;
  if (isPlainTerminal) return false;
  if (resumeExisting) return false;
  return !hasCachedSession;
}

/** Archived transcript sessions must be restored before they can be resumed. */
function shouldBlockArchivedSession({ isNew, isPlainTerminal, archived }) {
  return !isNew && !isPlainTerminal && !!archived;
}

/**
 * Match newly discovered transcript paths to waiting launched sessions.
 *
 * Evaluates each candidate transcript across all waiting sessions of the same
 * harness before claiming it:
 *   - A unique exact signal (originator tag, fork parent, or per-tab log UUID)
 *     wins immediately.
 *   - A heuristic match (e.g. workspace + spawn time) is adopted ONLY when
 *     exactly one waiting session matches and no exact match applies.
 *   - If multiple waiting sessions match ambiguously (including two concurrent
 *     forks of the same parent whose windows overlap), none of them claim the
 *     transcript — leaving them waiting rather than risking swapped tabs.
 */
function selectPendingLaunchMatches(pendingEntries, candidatePaths, getHarness, isOwned = () => false) {
  const waitingByRuntime = new Map();
  for (const [tempId, session] of pendingEntries) {
    if (session.exited || !session.pendingLaunch || session.realSessionId) continue;
    const harness = getHarness(session.runtime);
    if (!harness?.matchesLaunch || !harness?.readLaunchSignals) continue;
    if (!waitingByRuntime.has(harness.id)) waitingByRuntime.set(harness.id, { harness, entries: [] });
    waitingByRuntime.get(harness.id).entries.push({ tempId, session });
  }

  const matches = [];
  const claimedTempIds = new Set();
  const claimedRealIds = new Set();

  for (const { harness, entries } of waitingByRuntime.values()) {
    for (const filePath of candidatePaths) {
      const signals = harness.readLaunchSignals(filePath);
      if (!signals?.sessionId) continue;
      if (isOwned(signals.sessionId) || claimedRealIds.has(signals.sessionId)) continue;

      const exact = [];
      const heuristic = [];
      for (const entry of entries) {
        if (claimedTempIds.has(entry.tempId)) continue;
        if (!harness.matchesLaunch(signals, entry.session.pendingLaunch)) continue;
        if (harness.isExactLaunchMatch?.(signals, entry.session.pendingLaunch)) {
          exact.push(entry);
        } else {
          heuristic.push(entry);
        }
      }

      let winner = null;
      if (exact.length === 1) winner = exact[0];
      else if (exact.length === 0 && heuristic.length === 1) winner = heuristic[0];
      if (!winner) continue;

      claimedTempIds.add(winner.tempId);
      claimedRealIds.add(signals.sessionId);
      matches.push({ tempId: winner.tempId, session: winner.session, realId: signals.sessionId, signals });
    }
  }

  return matches;
}

module.exports = { shouldStartFresh, shouldBlockArchivedSession, selectPendingLaunchMatches };
