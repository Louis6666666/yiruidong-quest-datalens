const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');

const { aggregateSnapshots } = require('../src/services/panelAggregator');

test('aggregateSnapshots clips time-series rows to the selected date range when provided', () => {
  const result = aggregateSnapshots([
    {
      product_id: 'p1',
      snapshot_date: '2026-04-19',
      period_days: 7,
      ts_funnel: [
        { date: '2026-04-13', reach: 10 },
        { date: '2026-04-14', reach: 20 },
      ],
    },
    {
      product_id: 'p1',
      snapshot_date: '2026-04-26',
      period_days: 7,
      ts_funnel: [
        { date: '2026-04-20', reach: 30 },
        { date: '2026-04-26', reach: 40 },
        { date: '2026-04-27', reach: 50 },
      ],
    },
  ], { startDate: '2026-04-14', endDate: '2026-04-26' });

  assert.deepEqual(result.ts_funnel.map(row => row.date), [
    '2026-04-14',
    '2026-04-20',
    '2026-04-26',
  ]);
});

test('aggregateSnapshots keeps sparse metric history sparse instead of inventing zero/null rows', () => {
  const result = aggregateSnapshots([
    {
      product_id: 'p1',
      snapshot_date: '2024-11-10',
      period_days: 7,
      ts_funnel: [],
    },
    {
      product_id: 'p1',
      snapshot_date: '2025-04-06',
      period_days: 7,
      ts_funnel: [
        { date: '2025-03-31', reach: 10 },
        { date: '2025-04-01', reach: 20 },
      ],
    },
  ], { startDate: '2024-11-04', endDate: '2025-04-06' });

  assert.deepEqual(result.ts_funnel.map(row => row.date), [
    '2025-03-31',
    '2025-04-01',
  ]);
});
