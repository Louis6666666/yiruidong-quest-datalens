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

test('aggregateSnapshots returns LATEST snapshot scalar values without summing across weeks', () => {
  // Per the "no-aggregation" principle: deduped metrics like retained_7d
  // overlap across weeks (a user counted as retained on Mon-Sun is the same
  // user as the next week's retained set), so summing them is silently wrong.
  // The aggregator must surface the latest week's value and let the operator
  // / frontend decide how to interpret a multi-week range.
  const result = aggregateSnapshots([
    { product_id: 'p', snapshot_date: '2026-04-19', period_days: 7,
      retained_7d: 4222, active_users: 5500, arppu: 12.0,
      kpis: [{ label: 'engagement_kpi_active_users', value: '2,500 Users', numeric: 2500 }] },
    { product_id: 'p', snapshot_date: '2026-04-26', period_days: 7,
      retained_7d: 4358, active_users: 5800, arppu: 13.0,
      kpis: [{ label: 'engagement_kpi_active_users', value: '2,600 Users', numeric: 2600 }] },
    { product_id: 'p', snapshot_date: '2026-05-03', period_days: 7,
      retained_7d: 4440, active_users: 6049, arppu: 10.17,
      kpis: [{ label: 'engagement_kpi_active_users', value: '2,752 Users', numeric: 2752 }] },
  ]);

  assert.equal(result._weekCount, 3);
  assert.equal(result._endDate, '2026-05-03');
  // Scalars from latest snapshot only — NOT 4222+4358+4440=13020
  assert.equal(result.retained_7d, 4440);
  assert.equal(result.active_users, 6049);
  assert.equal(result.arppu, 10.17);
  // KPI strip from latest snapshot only — NOT summed/averaged across weeks
  assert.equal(result.kpis.length, 1);
  assert.equal(result.kpis[0].numeric, 2752);
  assert.equal(result.kpis[0].value, '2,752 Users');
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
