// Antigravity (`agy`) account usage.
//
// Mirrors codex-auth.js: invoke `agy usage --json` asynchronously, transform
// its quota groups/buckets into the shared `limits` row shape used by the
// status bar gauge and stats view.

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { formatResetTime } = require('./codex-auth');

const EXEC_TIMEOUT_MS = 15000;

/**
 * Locate the `agy` executable even when launched from the macOS Dock/Finder
 * where ~/.local/bin and /opt/homebrew/bin are not on process.env.PATH.
 */
function findAgyBinary() {
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return 'agy';
}

function shortWindowLabel(windowKey) {
  if (windowKey === '5h') return '5h';
  if (windowKey === 'weekly') return 'Week';
  return windowKey || 'Quota';
}

function shortGroupPrefix(groupName) {
  const name = String(groupName || '').trim();
  if (!name || /^gemini/i.test(name)) return '';
  if (/claude|gpt/i.test(name)) return '3P';
  return name.split(/\s+/)[0].slice(0, 8);
}

/**
 * Transform `agy usage --json` output into Switchboard's shared usage shape.
 *
 * `agy` reports `remaining_fraction` (1.0 = unused, 0.0 = exhausted), whereas
 * Switchboard's gauges display percent USED so all three CLIs read the same
 * direction (bar fills up toward 100%).
 *
 * Primary Gemini buckets always appear (5h first, then Week). Secondary groups
 * (e.g. third-party Claude/GPT buckets) only appear once used (> 0%) so the
 * status bar stays compact.
 */
function transformUsageResponse(raw) {
  const groups = raw?.command?.data?.groups;
  if (!Array.isArray(groups) || !groups.length) return {};

  const limits = [];
  const windowOrder = { '5h': 0, weekly: 1 };

  groups.forEach((group, groupIndex) => {
    const groupName = typeof group?.name === 'string' && group.name.trim() ? group.name.trim() : 'Antigravity';
    const isPrimary = groupIndex === 0 || /^gemini/i.test(groupName);
    const prefix = shortGroupPrefix(groupName);
    const buckets = Array.isArray(group?.buckets) ? [...group.buckets] : [];
    buckets.sort((a, b) => (windowOrder[a?.window] ?? 99) - (windowOrder[b?.window] ?? 99));

    for (const bucket of buckets) {
      if (!bucket || typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) continue;
      const clampedRemaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
      const usedPercent = Math.round((1 - clampedRemaining) * 100);
      if (!isPrimary && usedPercent <= 0) continue;

      const winShort = shortWindowLabel(bucket.window);
      const short = prefix ? `${prefix} ${winShort}` : winShort;
      const winLabel = bucket.window === '5h' ? '5-hour' : bucket.window === 'weekly' ? 'Weekly' : winShort;

      limits.push({
        kind: 'agy',
        runtime: 'agy',
        short,
        label: `${groupName} (${winLabel})`,
        model: groupName,
        percent: usedPercent,
        reset: formatResetTime(bucket.reset_time || null),
        severity: usedPercent >= 90 ? 'high' : 'normal',
      });
    }
  });

  if (!limits.length) return {};
  return {
    runtime: 'agy',
    limits,
    limitReached: limits.some(l => l.percent >= 100),
  };
}

let inFlight = null;

function fetchUsage(exec = execFile) {
  if (inFlight) return inFlight;
  const bin = findAgyBinary();
  inFlight = new Promise((resolve) => {
    exec(bin, ['usage', '--json'], { timeout: EXEC_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      inFlight = null;
      if (err || !stdout) {
        resolve(null);
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        resolve(parsed?.status === 'SUCCESS' ? parsed : null);
      } catch {
        resolve(null);
      }
    });
  });
  return inFlight;
}

async function fetchAndTransformUsage(exec) {
  try {
    const raw = await fetchUsage(exec);
    if (!raw) return {};
    return transformUsageResponse(raw);
  } catch {
    return {};
  }
}

module.exports = {
  findAgyBinary,
  transformUsageResponse,
  fetchUsage,
  fetchAndTransformUsage,
};
