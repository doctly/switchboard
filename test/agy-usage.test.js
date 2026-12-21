const { test } = require('node:test');
const assert = require('node:assert/strict');

const { transformUsageResponse } = require('../agy-auth');

test('transforms agy usage --json remaining fractions into used-percent gauge rows', () => {
  const raw = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8169, reset_time: '2026-12-28T16:26:30Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9671, reset_time: '2026-12-22T02:26:30Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.65, reset_time: '2026-12-22T02:26:30Z' },
            ],
          },
        ],
      },
    },
  };

  const usage = transformUsageResponse(raw);
  assert.equal(usage.runtime, 'agy');
  assert.equal(usage.limitReached, false);
  // 5h ordered before Week; 0%-used secondary bucket omitted, 35%-used secondary bucket kept.
  assert.equal(usage.limits.length, 3);
  assert.equal(usage.limits[0].short, '5h');
  assert.equal(usage.limits[0].percent, 3);
  assert.equal(usage.limits[1].short, 'Week');
  assert.equal(usage.limits[1].percent, 18);
  assert.equal(usage.limits[2].short, '3P 5h');
  assert.equal(usage.limits[2].percent, 35);
  assert.ok(usage.limits[0].reset);
});

test('flags limitReached and high severity when a bucket is exhausted', () => {
  const usage = transformUsageResponse({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0 }],
        }],
      },
    },
  });
  assert.equal(usage.limitReached, true);
  assert.equal(usage.limits[0].percent, 100);
  assert.equal(usage.limits[0].severity, 'high');
});

test('empty or malformed response yields an empty object', () => {
  assert.deepEqual(transformUsageResponse(null), {});
  assert.deepEqual(transformUsageResponse({}), {});
  assert.deepEqual(transformUsageResponse({ command: { data: { groups: [] } } }), {});
});
