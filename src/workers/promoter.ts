/**
 * Shadow-layer promoter.
 *
 * Reads parsed data from panel_* tables and writes to shadow_timeseries.
 * One row per (product, date, period, panel, attribution).
 *
 * Design principles (per vrdata paradigm):
 *   - Reads from panel_* (already validated, parsed) — not from raw_downloads directly.
 *   - Idempotent: safe to re-run; ON CONFLICT DO UPDATE overwrites.
 *   - Daily rows come from ts_* JSON arrays (true daily data points from CSVs).
 *   - Weekly/monthly rows come from scalar columns (Meta's pre-deduplicated KPIs).
 *   - Non-aggregatable metrics (WAU, retained users, etc.) are stored only at the
 *     period granularity they were scraped; the `period` field enforces this at query time.
 */

import { logger } from '@config/logger';
import { getDb } from '@config/database';
import { ShadowTimeseriesModel } from '@models/shadowTimeseriesModel';
import type { ShadowRow } from '@models/shadowTimeseriesModel';
import type { PanelName } from '../types/panels';

type PeriodTag = 'day' | 'week' | 'month';

function safeJson(v: unknown): unknown {
  if (!v || typeof v !== 'string') return null;
  try { return JSON.parse(v); } catch { return null; }
}

function periodTag(periodDays: number): PeriodTag {
  if (periodDays >= 28) return 'month';
  if (periodDays === 7)  return 'week';
  return 'day';
}

function kpiNumeric(row: Record<string, unknown>, label: string): number | null {
  const kpisArr = safeJson(row.kpis) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(kpisArr)) return null;
  const hit = kpisArr.find(k => k?.label === label);
  return typeof hit?.numeric === 'number' ? hit.numeric : null;
}

function rowNumber(row: Record<string, unknown>, key: string): number | null {
  return typeof row[key] === 'number' ? row[key] as number : null;
}

function kpiOrRow(row: Record<string, unknown>, label: string, key: string): number | null {
  return kpiNumeric(row, label) ?? rowNumber(row, key);
}

/** Merge multiple {date, value} arrays into a Map<date, partialMetrics>. */
function addSimpleSeries(
  map: Map<string, Record<string, number | null>>,
  tsJson: unknown,
  metricKey: string,
  valueKey = 'value',
): void {
  const arr = safeJson(tsJson) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(arr)) return;
  for (const pt of arr) {
    const date = typeof pt.date === 'string' ? pt.date.slice(0, 10) : null;
    if (!date) continue;
    const val = typeof pt[valueKey] === 'number' ? (pt[valueKey] as number) : null;
    const existing = map.get(date) ?? {};
    if (val != null) existing[metricKey] = val;
    map.set(date, existing);
  }
}

/** Merge a multi-key mergeByDate array (e.g. ts_growth, ts_funnel). */
function addMergedSeries(
  map: Map<string, Record<string, number | null>>,
  tsJson: unknown,
  keys: string[],
): void {
  const arr = safeJson(tsJson) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(arr)) return;
  for (const pt of arr) {
    const date = typeof pt.date === 'string' ? pt.date.slice(0, 10) : null;
    if (!date) continue;
    const existing = map.get(date) ?? {};
    for (const k of keys) {
      const val = typeof pt[k] === 'number' ? (pt[k] as number) : null;
      if (val != null) existing[k] = val;
    }
    map.set(date, existing);
  }
}

/** Build ShadowRows from a date→metrics map. */
function mapToRows(
  map: Map<string, Record<string, number | null>>,
  productId: string,
  period: PeriodTag,
  panel: string,
  snapshotDate: string,
  attribution = '',
): ShadowRow[] {
  return [...map.entries()]
    .filter(([, m]) => Object.keys(m).length > 0)
    .map(([date, metrics]) => ({
      product_id: productId,
      date,
      period,
      panel,
      attribution,
      metrics,
      source_snapshot: snapshotDate,
    }));
}

// ── Panel-specific promoters ──────────────────────────────────────────────────

function promoteRevenue(productId: string, snapshotDate: string, periodDays: number): void {
  const db  = getDb();
  const row = db.prepare(
    'SELECT * FROM panel_revenue WHERE product_id=? AND snapshot_date=? AND period_days=?'
  ).get(productId, snapshotDate, periodDays) as Record<string, unknown> | undefined;
  if (!row) return;

  const period = periodTag(periodDays);
  const rows: ShadowRow[] = [];

  // ── Daily rows (from ts_* arrays) ──
  if (period !== 'week' && period !== 'month') return; // only week/month carry day arrays
  // For period='week', ts_* arrays contain the 7 daily points within that week.
  const daily = new Map<string, Record<string, number | null>>();

  // ts_total_revenue: [{date, type, component, revenue}] — split by type+component
  // (2026-05-22: csvMappers now emits `component: 'app' | 'addon'` per row so
  // we can populate app_refunds and addon_refunds per day directly. Older rows
  // without `component` fall back to lumping into total only.)
  const tsTotalRev = safeJson(row.ts_total_revenue) as Array<Record<string, unknown>> | null;
  if (Array.isArray(tsTotalRev)) {
    for (const pt of tsTotalRev) {
      const date = typeof pt.date === 'string' ? pt.date.slice(0, 10) : null;
      if (!date) continue;
      const rev = typeof pt.revenue === 'number' ? pt.revenue : null;
      if (rev == null) continue;
      const m = daily.get(date) ?? {};
      const component = typeof pt.component === 'string' ? pt.component : null;
      if (pt.type === 'refunds') {
        m.total_refunds = (m.total_refunds ?? 0) + rev;
        if (component === 'app')   m.app_refunds   = (m.app_refunds   ?? 0) + rev;
        if (component === 'addon') m.addon_refunds = (m.addon_refunds ?? 0) + rev;
      } else {
        m.gross_revenue = (m.gross_revenue ?? 0) + rev;
        m.total_revenue = (m.total_revenue ?? 0) + rev;   // legacy mirror
        if (component === 'app')   m.app_sales_revenue = (m.app_sales_revenue ?? 0) + rev;
        if (component === 'addon') m.addon_revenue     = (m.addon_revenue     ?? 0) + rev;
      }
      daily.set(date, m);
    }
  }
  // Net revenue per day = gross - refunds (computed after both are summed)
  for (const m of daily.values()) {
    if (typeof m.gross_revenue === 'number') {
      m.net_revenue = m.gross_revenue - (m.total_refunds ?? 0);
    }
  }

  // app_sales_revenue / copies_sold ts CSVs are paid-only; only override if
  // the daily aggregate from ts_total_revenue is missing for that field.
  addSimpleSeries(daily, row.ts_app_sales_revenue, 'app_sales_revenue');
  addSimpleSeries(daily, row.ts_copies_sold,        'copies_sold');
  addSimpleSeries(daily, row.ts_refunds,            'total_refunds');

  // ts_addon_revenue: [{date, revenue, entitlements}]
  const tsAddon = safeJson(row.ts_addon_revenue) as Array<Record<string, unknown>> | null;
  if (Array.isArray(tsAddon)) {
    for (const pt of tsAddon) {
      const date = typeof pt.date === 'string' ? pt.date.slice(0, 10) : null;
      if (!date) continue;
      const m = daily.get(date) ?? {};
      if (typeof pt.revenue === 'number')      m.addon_revenue      = pt.revenue;
      if (typeof pt.entitlements === 'number') m.addon_entitlements = pt.entitlements;
      daily.set(date, m);
    }
  }

  // ts_entitlement_grants: [{date, grant_reason, count}] — split by reason
  // (2026-05-22: 'Copies sold' reason → copies_sold; others → key_entitlements;
  //  the sum → app_entitlements. Legacy total_entitlements is the addon
  //  entitlement total, NOT app entitlements — kept for backward compat below.)
  const tsGrants = safeJson(row.ts_entitlement_grants) as Array<Record<string, unknown>> | null;
  if (Array.isArray(tsGrants)) {
    for (const pt of tsGrants) {
      const date = typeof pt.date === 'string' ? pt.date.slice(0, 10) : null;
      if (!date || typeof pt.count !== 'number') continue;
      const m = daily.get(date) ?? {};
      m.app_entitlements = (m.app_entitlements ?? 0) + pt.count;
      const reason = (typeof pt.grant_reason === 'string' ? pt.grant_reason : '').toLowerCase();
      if (reason === 'copies sold') m.copies_sold      = (m.copies_sold      ?? 0) + pt.count;
      else                          m.key_entitlements = (m.key_entitlements ?? 0) + pt.count;
      daily.set(date, m);
    }
  }

  rows.push(...mapToRows(daily, productId, 'day', 'revenue', snapshotDate));

  // ── Weekly / monthly scalar row ──
  // copies_sold is also exposed as a scalar column post-rebuild; fall back to
  // KPI JSON for any pre-rebuild rows that still have NULL copies_sold.
  const kpisArr = safeJson(row.kpis) as Array<Record<string, unknown>> | null;
  const kpiNum = (label: string): number | null => {
    if (!Array.isArray(kpisArr)) return null;
    const hit = kpisArr.find(k => k?.label === label);
    return typeof hit?.numeric === 'number' ? hit.numeric : null;
  };

  rows.push({
    product_id:      productId,
    date:            snapshotDate,
    period,
    panel:           'revenue',
    attribution:     '',
    source_snapshot: snapshotDate,
    metrics: {
      // ── New unambiguous scalars (2026-05-22) ──
      gross_revenue:      typeof row.gross_revenue      === 'number' ? row.gross_revenue      : null,
      net_revenue:        typeof row.net_revenue        === 'number' ? row.net_revenue        : null,
      app_sales_revenue:  typeof row.app_sales_revenue  === 'number' ? row.app_sales_revenue  : null,
      addon_revenue:      typeof row.addon_revenue      === 'number' ? row.addon_revenue      : null,
      app_refunds:        typeof row.app_refunds        === 'number' ? row.app_refunds        : null,
      addon_refunds:      typeof row.addon_refunds      === 'number' ? row.addon_refunds      : null,
      total_refunds:      typeof row.total_refunds      === 'number' ? row.total_refunds      : null,
      app_entitlements:   typeof row.app_entitlements   === 'number' ? row.app_entitlements   : null,
      copies_sold:        typeof row.copies_sold        === 'number' ? row.copies_sold        : kpiNum('revenue_copies_sold'),
      key_entitlements:   typeof row.key_entitlements   === 'number' ? row.key_entitlements   : null,
      addon_entitlements: typeof row.addon_entitlements === 'number' ? row.addon_entitlements : null,
      // ── Legacy mirrors (deprecated) ──
      total_revenue:      typeof row.total_revenue      === 'number' ? row.total_revenue      : null,
      total_entitlements: typeof row.total_entitlements === 'number' ? row.total_entitlements : null,
    },
  });

  ShadowTimeseriesModel.upsert(rows);
}

function promoteEngagement(productId: string, snapshotDate: string, periodDays: number): void {
  const db  = getDb();
  const row = db.prepare(
    'SELECT * FROM panel_engagement WHERE product_id=? AND snapshot_date=? AND period_days=?'
  ).get(productId, snapshotDate, periodDays) as Record<string, unknown> | undefined;
  if (!row) return;

  const period = periodTag(periodDays);
  const rows: ShadowRow[] = [];
  const daily = new Map<string, Record<string, number | null>>();

  addSimpleSeries(daily, row.ts_active_users, 'active_users');
  addMergedSeries(daily, row.ts_growth, ['new_users', 'retained_7d', 'retained_30d', 'resurrected_7d', 'resurrected_30d']);
  addMergedSeries(daily, row.ts_time_spent, ['per_user_min', 'per_session_min']);

  rows.push(...mapToRows(daily, productId, 'day', 'engagement', snapshotDate));

  rows.push({
    product_id:      productId,
    date:            snapshotDate,
    period,
    panel:           'engagement',
    attribution:     '',
    source_snapshot: snapshotDate,
    metrics: {
      active_users:              kpiOrRow(row, 'engagement_kpi_active_users', 'active_users'),
      new_users:                 kpiOrRow(row, 'engagement_kpi_growth_new_users', 'new_users'),
      retained_7d:               kpiOrRow(row, 'engagement_kpi_growth_retained_previous_7_days', 'retained_7d'),
      retained_30d:              kpiOrRow(row, 'engagement_kpi_growth_retained_previous_30_days', 'retained_30d'),
      resurrected_7d:            kpiOrRow(row, 'engagement_kpi_growth_resurrected_previous_7_days', 'resurrected_7d'),
      resurrected_30d:           kpiOrRow(row, 'engagement_kpi_growth_resurrected_previous_30_days', 'resurrected_30d'),
      avg_time_per_user_minutes: kpiOrRow(row, 'engagement_kpi_avg_time_per_user', 'avg_time_per_user_minutes'),
      avg_time_per_session_minutes: kpiOrRow(row, 'engagement_kpi_avg_time_per_session', 'avg_time_per_session_minutes'),
    },
  });

  ShadowTimeseriesModel.upsert(rows);
}

function promoteFunnel(productId: string, snapshotDate: string, periodDays: number, attribution: string): void {
  const db  = getDb();
  const row = db.prepare(
    'SELECT * FROM panel_funnel WHERE product_id=? AND snapshot_date=? AND period_days=? AND attribution=?'
  ).get(productId, snapshotDate, periodDays, attribution) as Record<string, unknown> | undefined;
  if (!row) return;

  const period = periodTag(periodDays);
  const rows: ShadowRow[] = [];
  const daily = new Map<string, Record<string, number | null>>();

  addMergedSeries(daily, row.ts_funnel, ['reach', 'clicks', 'conversions', 'wishlist_adds']);

  rows.push(...mapToRows(daily, productId, 'day', 'funnel', snapshotDate, attribution));

  rows.push({
    product_id:      productId,
    date:            snapshotDate,
    period,
    panel:           'funnel',
    attribution,
    source_snapshot: snapshotDate,
    metrics: {
      reach:       typeof row.reach       === 'number' ? row.reach       : null,
      clicks:      typeof row.clicks      === 'number' ? row.clicks      : null,
      conversions: typeof row.conversions === 'number' ? row.conversions : null,
      wishlist_adds: typeof row.wishlist_adds === 'number' ? row.wishlist_adds : null,
      new_users:   typeof row.new_users   === 'number' ? row.new_users   : null,
    },
  });

  ShadowTimeseriesModel.upsert(rows);
}

function promoteAddonContent(productId: string, snapshotDate: string, periodDays: number): void {
  const db  = getDb();
  const row = db.prepare(
    'SELECT * FROM panel_addon_content WHERE product_id=? AND snapshot_date=? AND period_days=?'
  ).get(productId, snapshotDate, periodDays) as Record<string, unknown> | undefined;
  if (!row) return;

  const period = periodTag(periodDays);
  const rows: ShadowRow[] = [];
  const daily = new Map<string, Record<string, number | null>>();

  addSimpleSeries(daily, row.ts_arppu, 'arppu');
  addSimpleSeries(daily, row.ts_arpu,  'arpu');

  // ts_addon_revenue shape: [{date, revenue, entitlements}]
  const tsAddon = safeJson(row.ts_addon_revenue) as Array<Record<string, unknown>> | null;
  if (Array.isArray(tsAddon)) {
    for (const pt of tsAddon) {
      const date = typeof pt.date === 'string' ? pt.date.slice(0, 10) : null;
      if (!date) continue;
      const m = daily.get(date) ?? {};
      if (typeof pt.revenue === 'number')      m.addon_revenue      = pt.revenue;
      if (typeof pt.entitlements === 'number') m.addon_entitlements = pt.entitlements;
      daily.set(date, m);
    }
  }

  rows.push(...mapToRows(daily, productId, 'day', 'addon_content', snapshotDate));

  rows.push({
    product_id:      productId,
    date:            snapshotDate,
    period,
    panel:           'addon_content',
    attribution:     '',
    source_snapshot: snapshotDate,
    metrics: {
      arppu:              typeof row.arppu              === 'number' ? row.arppu              : null,
      arpu:               typeof row.arpu               === 'number' ? row.arpu               : null,
      total_entitlements: typeof row.total_entitlements === 'number' ? row.total_entitlements : null,
    },
  });

  ShadowTimeseriesModel.upsert(rows);
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Promote a single (product, panel, snapshotDate, periodDays) unit to shadow.
 * Called by persister immediately after a successful panel write.
 */
export function promotePanel(
  panel: PanelName,
  productId: string,
  snapshotDate: string,
  periodDays: number,
  attribution?: string,
): void {
  try {
    switch (panel) {
      case 'revenue':       promoteRevenue(productId, snapshotDate, periodDays); break;
      case 'engagement':    promoteEngagement(productId, snapshotDate, periodDays); break;
      case 'funnel':        promoteFunnel(productId, snapshotDate, periodDays, attribution ?? ''); break;
      case 'addon_content': promoteAddonContent(productId, snapshotDate, periodDays); break;
      case 'overview':      break; // overview has no daily time series
    }
  } catch (err) {
    logger.warn(`[promoter] ${panel} ${productId} ${snapshotDate} failed: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Backfill: promote every existing row in all panel_* tables.
 * Run once after deploying the shadow layer, then keep it current via promotePanel.
 */
export async function promoteAll(): Promise<{ promoted: number; errors: number }> {
  const db = getDb();
  let promoted = 0;
  let errors   = 0;

  const panels: Array<{ table: string; panel: PanelName; hasAttrib: boolean }> = [
    { table: 'panel_revenue',       panel: 'revenue',       hasAttrib: false },
    { table: 'panel_engagement',    panel: 'engagement',    hasAttrib: false },
    { table: 'panel_funnel',        panel: 'funnel',        hasAttrib: true  },
    { table: 'panel_addon_content', panel: 'addon_content', hasAttrib: false },
  ];

  for (const { table, panel, hasAttrib } of panels) {
    const rows = db.prepare(
      `SELECT product_id, snapshot_date, period_days${hasAttrib ? ', attribution' : ''} FROM ${table}`
    ).all() as Array<{ product_id: string; snapshot_date: string; period_days: number; attribution?: string }>;

    logger.info(`[promoter:backfill] ${panel}: ${rows.length} rows`);

    for (const row of rows) {
      try {
        promotePanel(panel, row.product_id, row.snapshot_date, row.period_days, row.attribution);
        promoted++;
      } catch (err) {
        logger.warn(`[promoter:backfill] ${panel} ${row.product_id} ${row.snapshot_date}: ${err instanceof Error ? err.message : err}`);
        errors++;
      }
    }
  }

  logger.info(`[promoter:backfill] done — promoted=${promoted} errors=${errors}`);
  return { promoted, errors };
}
