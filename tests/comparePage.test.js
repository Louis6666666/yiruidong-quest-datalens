const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Run comparePage.js in THIS vm context (not a fresh one) so Map/Object/Array
// prototypes are shared with the test runner — otherwise deepEqual fails on
// cross-realm prototype identity. Stub the browser globals comparePage.js
// reaches for at module load time (window, document, fetch, echarts).
function loadComparePage() {
  const noop = () => {};
  global.window = { ComparePage: undefined, allProducts: [], location: { hostname: 'localhost' } };
  global.document = {
    getElementById: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ classList: { add() {}, remove() {}, toggle() {} } }),
  };
  global.fetch = () => Promise.reject(new Error('fetch stub not used in unit tests'));
  global.echarts = { init: () => ({ setOption: noop, dispose: noop, resize: noop }), getInstanceByDom: () => null };

  const code = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'comparePage.js'), 'utf8');
  vm.runInThisContext(code);
  if (!global.window.ComparePage) throw new Error('ComparePage was not exposed on window');
  return global.window.ComparePage._internals;
}

test('mapDaily extracts {date, value} pairs from a JSON time series field', () => {
  const { mapDaily } = loadComparePage();
  const ts = JSON.stringify([
    { date: '2026-04-27', value: 857 },
    { date: '2026-04-28', value: 811 },
  ]);
  const out = mapDaily(ts, 'value');
  assert.deepEqual(out, [
    { date: '2026-04-27', value: 857 },
    { date: '2026-04-28', value: 811 },
  ]);
});

test('mapDaily skips rows missing date or value (rather than emitting NaN)', () => {
  const { mapDaily } = loadComparePage();
  const out = mapDaily([
    { date: '2026-04-27', value: 100 },
    { date: '2026-04-28' },              // missing value
    { value: 50 },                        // missing date
    { date: '2026-04-29', value: null },  // null value
  ], 'value');
  assert.deepEqual(out, [{ date: '2026-04-27', value: 100 }]);
});

test('mapDaily accepts both array and JSON-string inputs (panel field can be either)', () => {
  const { mapDaily } = loadComparePage();
  const arr = [{ date: '2026-04-27', new_users: 48 }];
  assert.deepEqual(mapDaily(arr, 'new_users'), [{ date: '2026-04-27', value: 48 }]);
  assert.deepEqual(mapDaily(JSON.stringify(arr), 'new_users'), [{ date: '2026-04-27', value: 48 }]);
});

test('kpiNumeric reads .numeric by .label, ignoring missing or non-numeric entries', () => {
  const { kpiNumeric } = loadComparePage();
  const kpis = JSON.stringify([
    { label: 'engagement_kpi_active_users', value: '2,752 Users', numeric: 2752 },
    { label: 'engagement_kpi_growth_new_users', value: '471 New users', numeric: 471 },
    { label: 'broken_label', value: 'no numeric' },  // numeric missing
  ]);
  assert.equal(kpiNumeric(kpis, 'engagement_kpi_active_users'), 2752);
  assert.equal(kpiNumeric(kpis, 'engagement_kpi_growth_new_users'), 471);
  assert.equal(kpiNumeric(kpis, 'broken_label'), null);
  assert.equal(kpiNumeric(kpis, 'missing_label'), null);
});

test('computePayingUsersWeek divides addon_revenue by addon_kpi_arppu, guarding against zero', () => {
  const { computePayingUsersWeek } = loadComparePage();
  const ok = {
    addon_revenue: 4500,
    kpis_addon: [{ label: 'addon_kpi_arppu', numeric: 15 }],
  };
  assert.equal(computePayingUsersWeek(ok), 300);

  const zeroArppu = {
    addon_revenue: 4500,
    kpis_addon: [{ label: 'addon_kpi_arppu', numeric: 0 }],
  };
  assert.equal(computePayingUsersWeek(zeroArppu), null);

  const noRev = {
    addon_revenue: null,
    kpis_addon: [{ label: 'addon_kpi_arppu', numeric: 15 }],
  };
  assert.equal(computePayingUsersWeek(noRev), null);
});

test('computePayingUsersDaily zeros out days where ARPPU is zero (avoid Infinity / NaN)', () => {
  const { computePayingUsersDaily } = loadComparePage();
  const out = computePayingUsersDaily({
    ts_addon_revenue: [
      { date: '2026-05-01', revenue: 100 },
      { date: '2026-05-02', revenue: 200 },
      { date: '2026-05-03', revenue: 300 },
    ],
    ts_arppu: [
      { date: '2026-05-01', value: 10 },
      { date: '2026-05-02', value: 0 },     // zero arppu — guard kicks in
      { date: '2026-05-03', value: 15 },
    ],
  });
  assert.deepEqual(out.map(r => [r.date, Math.round(r.value * 100) / 100]), [
    ['2026-05-01', 10],
    ['2026-05-02', 0],
    ['2026-05-03', 20],
  ]);
});

test('buildSeries returns daily series for granularity=day, weekly point for granularity=week', () => {
  const { buildSeries, METRIC_BY_KEY } = loadComparePage();
  const reach = METRIC_BY_KEY.reach;
  const snapshots = [
    {
      snapshot_date: '2026-05-03',
      period_days: 7,
      reach: 232057,
      ts_funnel: JSON.stringify([
        { date: '2026-04-27', reach: 30000, clicks: 400, conversions: 50 },
        { date: '2026-04-28', reach: 31000, clicks: 420, conversions: 55 },
      ]),
    },
  ];
  const dayOut = buildSeries(snapshots, reach, 'day');
  assert.deepEqual(dayOut.map(r => r.x), ['2026-04-27', '2026-04-28']);
  assert.deepEqual(dayOut.map(r => r.y), [30000, 31000]);

  const weekOut = buildSeries(snapshots, reach, 'week');
  assert.deepEqual(weekOut, [{ x: '2026-05-03', y: 232057, date: '2026-05-03' }]);
});

test('buildSeries dedups duplicate days from overlapping windows', () => {
  const { buildSeries, METRIC_BY_KEY } = loadComparePage();
  const reach = METRIC_BY_KEY.reach;
  const snapshots = [
    { snapshot_date: '2026-05-03', period_days: 7, ts_funnel: [{ date: '2026-04-27', reach: 100, clicks: 0, conversions: 0 }] },
    // Same date appears in two consecutive snapshots — should dedup, keep first.
    { snapshot_date: '2026-05-10', period_days: 7, ts_funnel: [{ date: '2026-04-27', reach: 999, clicks: 0, conversions: 0 }] },
  ];
  const out = buildSeries(snapshots, reach, 'day');
  assert.equal(out.length, 1);
  assert.equal(out[0].y, 100);
});

test('buildSeries drops null/undefined weekly KPI values (gap, not zero)', () => {
  const { buildSeries, METRIC_BY_KEY } = loadComparePage();
  const arppu = METRIC_BY_KEY.arppu;
  const snapshots = [
    { snapshot_date: '2026-04-26', period_days: 7, kpis: [{ label: 'addon_kpi_arppu', numeric: 12 }] },
    { snapshot_date: '2026-05-03', period_days: 7, kpis: [] },              // missing — should be skipped
    { snapshot_date: '2026-05-10', period_days: 7, kpis: [{ label: 'addon_kpi_arppu', numeric: 14 }] },
  ];
  const out = buildSeries(snapshots, arppu, 'week');
  assert.deepEqual(out.map(r => r.x), ['2026-04-26', '2026-05-10']);
});

test('buildSeries with granularity=month picks period_days 28..31 rows and skips weekly', () => {
  const { buildSeries, METRIC_BY_KEY } = loadComparePage();
  const arppu = METRIC_BY_KEY.arppu;
  const snapshots = [
    // Mixed weekly + monthly — granularity='month' must pick only monthly.
    { snapshot_date: '2026-04-26', period_days: 7,  kpis: [{ label: 'addon_kpi_arppu', numeric: 12 }] },
    { snapshot_date: '2026-05-03', period_days: 7,  kpis: [{ label: 'addon_kpi_arppu', numeric: 14 }] },
    { snapshot_date: '2026-04-30', period_days: 30, kpis: [{ label: 'addon_kpi_arppu', numeric: 15 }] },
    { snapshot_date: '2026-03-31', period_days: 31, kpis: [{ label: 'addon_kpi_arppu', numeric: 13 }] },
    { snapshot_date: '2026-02-28', period_days: 28, kpis: [{ label: 'addon_kpi_arppu', numeric: 11 }] },
  ];
  const monthOut = buildSeries(snapshots, arppu, 'month');
  assert.deepEqual(monthOut.map(r => r.x), ['2026-04-30', '2026-03-31', '2026-02-28']);
  assert.deepEqual(monthOut.map(r => r.y), [15, 13, 11]);
  // And week granularity must STILL only see the weekly rows.
  const weekOut = buildSeries(snapshots, arppu, 'week');
  assert.deepEqual(weekOut.map(r => r.x), ['2026-04-26', '2026-05-03']);
});

test('realignToLaunch converts dates to weeks-since-launch integer offsets', () => {
  const { realignToLaunch } = loadComparePage();
  const series = [
    { x: '2025-01-05', y: 100, date: '2025-01-05' },  // week 0
    { x: '2025-01-12', y: 110, date: '2025-01-12' },  // week 1
    { x: '2025-01-26', y: 130, date: '2025-01-26' },  // week 3
  ];
  const out = realignToLaunch(series, '2025-01-05', 'week');
  assert.deepEqual(out.map(r => r.x), [0, 1, 3]);
});

test('shiftSeriesBackward moves x dates earlier by N weeks (lag analysis)', () => {
  const { shiftSeriesBackward } = loadComparePage();
  const series = [
    { x: '2025-01-12', y: 100 },
    { x: '2025-01-19', y: 110 },
  ];
  const out = shiftSeriesBackward(series, 1, 'week');
  assert.deepEqual(out.map(r => r.x), ['2025-01-05', '2025-01-12']);
});

test('METRICS registry covers the current metrics across two business lines', () => {
  const { METRICS } = loadComparePage();
  assert.equal(METRICS.length, 14);
  const byGroup = METRICS.reduce((m, x) => ((m[x.group] = (m[x.group] || 0) + 1), m), {});
  assert.equal(byGroup.funnel, 7, 'funnel line: reach/clicks/conversions/wishlist/new_users + 2 paying-user variants');
  assert.equal(byGroup.lifecycle, 7, 'lifecycle line: DAU + 4 retention/resurrection + total_revenue + arppu');
});

test('paying_users_copies metric only applies to paid products (free_iap has no copies concept)', () => {
  const { METRIC_BY_KEY } = loadComparePage();
  const m = METRIC_BY_KEY.paying_users_copies;
  assert.deepEqual(m.applies, ['paid']);
});

test('paying_users_iap metric applies to paid + free_iap (free_referral has no addon_revenue)', () => {
  const { METRIC_BY_KEY } = loadComparePage();
  const m = METRIC_BY_KEY.paying_users_iap;
  assert.deepEqual(m.applies, ['paid', 'free_iap']);
});

test('PRODUCT_PAIRS hard-codes the known paid/referral pairs', () => {
  const { PRODUCT_PAIRS } = loadComparePage();
  assert.equal(PRODUCT_PAIRS.length, 5);
  const ids = PRODUCT_PAIRS.map(p => p.id).sort();
  assert.deepEqual(ids, ['bf-ff', 'hn-sf', 'hs-hf', 'pd-df', 're-ef']);
});

test('productTypeShort maps backend product_type strings to free/paid/iap labels', () => {
  const { productTypeShort } = loadComparePage();
  assert.equal(productTypeShort('paid'), 'paid');
  assert.equal(productTypeShort('free_referral'), 'free');
  assert.equal(productTypeShort('free_iap'), 'iap');
  assert.equal(productTypeShort('unknown'), 'unknown');
});

test('addDaysIso adds and subtracts whole days from an ISO date string', () => {
  const { addDaysIso } = loadComparePage();
  assert.equal(addDaysIso('2026-05-03', 0), '2026-05-03');
  assert.equal(addDaysIso('2026-05-03', -6), '2026-04-27');
  assert.equal(addDaysIso('2026-04-27', 7), '2026-05-04');
  // month boundary
  assert.equal(addDaysIso('2026-02-28', 1), '2026-03-01');
  // year boundary
  assert.equal(addDaysIso('2025-12-30', 5), '2026-01-04');
});

test('filterSnapshotsByRange keeps only snapshots within [start, end] inclusive', () => {
  const { filterSnapshotsByRange } = loadComparePage();
  const snaps = [
    { snapshot_date: '2026-01-04' },
    { snapshot_date: '2026-02-15' },
    { snapshot_date: '2026-03-22' },
    { snapshot_date: '2026-05-03' },
  ];
  const out = filterSnapshotsByRange(snaps, '2026-02-15', '2026-03-22');
  assert.deepEqual(out.map(s => s.snapshot_date), ['2026-02-15', '2026-03-22']);
});

test('filterSnapshotsByRange passes through when start/end are null (no filter)', () => {
  const { filterSnapshotsByRange } = loadComparePage();
  const snaps = [{ snapshot_date: '2026-01-04' }, { snapshot_date: '2026-05-03' }];
  assert.equal(filterSnapshotsByRange(snaps, null, null).length, 2);
});

test('unionWeeks dedups + sorts snapshot_dates across multiple products, skipping monthly rows', () => {
  const { unionWeeks } = loadComparePage();
  const out = unionWeeks({
    PD: [
      { snapshot_date: '2026-04-26', period_days: 7 },
      { snapshot_date: '2026-05-03', period_days: 7 },
      { snapshot_date: '2026-04-30', period_days: 30 },  // monthly — must be excluded
    ],
    HS: [
      { snapshot_date: '2026-02-15', period_days: 7 },
      { snapshot_date: '2026-04-26', period_days: 7 },   // overlap on 04-26
      { snapshot_date: '2026-02-28', period_days: 28 },  // monthly — excluded
    ],
  });
  assert.deepEqual(out, ['2026-02-15', '2026-04-26', '2026-05-03']);
});

test('applyWeeksPreset returns the last N weeks, or full range for "all"', () => {
  const { applyWeeksPreset } = loadComparePage();
  const weeks = ['2026-01-04', '2026-01-11', '2026-01-18', '2026-01-25', '2026-02-01'];
  // last 2 weeks
  assert.deepEqual(applyWeeksPreset(weeks, 2), { start: '2026-01-25', end: '2026-02-01' });
  // last 3 weeks
  assert.deepEqual(applyWeeksPreset(weeks, 3), { start: '2026-01-18', end: '2026-02-01' });
  // full range
  assert.deepEqual(applyWeeksPreset(weeks, 'all'), { start: '2026-01-04', end: '2026-02-01' });
  // n exceeds available — clamps to full range
  assert.deepEqual(applyWeeksPreset(weeks, 10), { start: '2026-01-04', end: '2026-02-01' });
});

test('defaultRangeFromWeeks defaults to last 26 weeks (or full when shorter)', () => {
  const { defaultRangeFromWeeks } = loadComparePage();
  const long = Array.from({ length: 78 }, (_, i) => `2024-01-${String(i + 1).padStart(2, '0')}`);
  const r = defaultRangeFromWeeks(long);
  assert.equal(r.end, long[long.length - 1]);
  assert.equal(r.start, long[long.length - 26]);
  // shorter than 26 — uses full range
  const short = ['2026-04-26', '2026-05-03'];
  assert.deepEqual(defaultRangeFromWeeks(short), { start: '2026-04-26', end: '2026-05-03' });
  // empty
  assert.deepEqual(defaultRangeFromWeeks([]), { start: null, end: null });
});
