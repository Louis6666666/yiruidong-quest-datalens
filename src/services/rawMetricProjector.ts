import { getDb } from '@config/database';
import { logger } from '@config/logger';
import type { PanelEngagementInput, PanelFunnelInput, PanelRevenueInput } from '../types/panels';

type Period = 'day' | 'week' | 'month';
type Quality = 'observed' | 'event_fallback' | 'last_touch_verified' | 'manual';

function periodFromDays(periodDays: number): Period {
  if (periodDays >= 28) return 'month';
  if (periodDays === 7) return 'week';
  return 'day';
}

function addDaysIso(date: string, delta: number): string {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + delta);
  return d.toISOString().slice(0, 10);
}

function sourceQuality(attribution?: string): Quality {
  if (attribution === 'event surface') return 'event_fallback';
  if (attribution === 'last-touch surface') return 'last_touch_verified';
  return 'observed';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function pointDate(point: { date?: string }): string | null {
  return typeof point.date === 'string' ? point.date.slice(0, 10) : null;
}

function upsertAdditive(params: {
  productId: string;
  metricDate: string;
  sourcePanel: string;
  metricName: string;
  value: number | null | undefined;
  attribution?: string;
  surface?: string;
  sourceSnapshotDate?: string;
  sourcePeriodDays?: number;
  runId?: string;
  quality?: Quality;
}): void {
  if (!isFiniteNumber(params.value)) return;
  getDb().prepare(`
    INSERT INTO raw_additive_metrics (
      product_id, metric_date, source_panel, metric_name, attribution, surface,
      value, source_snapshot_date, source_period_days, run_id, quality, updated_at
    ) VALUES (
      @productId, @metricDate, @sourcePanel, @metricName, @attribution, @surface,
      @value, @sourceSnapshotDate, @sourcePeriodDays, @runId, @quality, datetime('now')
    )
    ON CONFLICT(product_id, metric_date, source_panel, metric_name, attribution, surface) DO UPDATE SET
      value=excluded.value,
      source_snapshot_date=excluded.source_snapshot_date,
      source_period_days=excluded.source_period_days,
      run_id=excluded.run_id,
      quality=excluded.quality,
      updated_at=excluded.updated_at
  `).run({
    productId: params.productId,
    metricDate: params.metricDate,
    sourcePanel: params.sourcePanel,
    metricName: params.metricName,
    attribution: params.attribution ?? '',
    surface: params.surface ?? '',
    value: params.value,
    sourceSnapshotDate: params.sourceSnapshotDate ?? null,
    sourcePeriodDays: params.sourcePeriodDays ?? null,
    runId: params.runId ?? null,
    quality: params.quality ?? 'observed',
  });
}

function upsertSnapshot(params: {
  productId: string;
  snapshotDate: string;
  period: Period;
  sourcePanel: string;
  metricName: string;
  value: number | null | undefined;
  attribution?: string;
  surface?: string;
  sourceSnapshotDate?: string;
  sourcePeriodDays?: number;
  runId?: string;
  isCalculated?: boolean;
}): void {
  if (params.value !== null && params.value !== undefined && !isFiniteNumber(params.value)) return;
  getDb().prepare(`
    INSERT INTO raw_snapshot_metrics (
      product_id, snapshot_date, period, source_panel, metric_name, attribution, surface,
      value, source_snapshot_date, source_period_days, run_id, is_calculated, updated_at
    ) VALUES (
      @productId, @snapshotDate, @period, @sourcePanel, @metricName, @attribution, @surface,
      @value, @sourceSnapshotDate, @sourcePeriodDays, @runId, @isCalculated, datetime('now')
    )
    ON CONFLICT(product_id, snapshot_date, period, source_panel, metric_name, attribution, surface) DO UPDATE SET
      value=excluded.value,
      source_snapshot_date=excluded.source_snapshot_date,
      source_period_days=excluded.source_period_days,
      run_id=excluded.run_id,
      is_calculated=excluded.is_calculated,
      updated_at=excluded.updated_at
  `).run({
    productId: params.productId,
    snapshotDate: params.snapshotDate,
    period: params.period,
    sourcePanel: params.sourcePanel,
    metricName: params.metricName,
    attribution: params.attribution ?? '',
    surface: params.surface ?? '',
    value: params.value ?? null,
    sourceSnapshotDate: params.sourceSnapshotDate ?? null,
    sourcePeriodDays: params.sourcePeriodDays ?? null,
    runId: params.runId ?? null,
    isCalculated: params.isCalculated ? 1 : 0,
  });
}

function refreshFunnelAttributionStatus(input: PanelFunnelInput): void {
  const period = periodFromDays(input.period_days ?? 7);
  const attribution = input.attribution ?? 'last-touch surface';
  const snapshotDate = input.snapshot_date;
  const existing = getDb().prepare(`
    SELECT event_snapshot_date, last_touch_snapshot_date
    FROM funnel_attribution_status
    WHERE product_id=? AND snapshot_date=? AND period=?
  `).get(input.product_id, snapshotDate, period) as
    | { event_snapshot_date: string | null; last_touch_snapshot_date: string | null }
    | undefined;

  const eventSnapshotDate = attribution === 'event surface'
    ? snapshotDate
    : existing?.event_snapshot_date ?? null;
  const lastTouchSnapshotDate = attribution === 'last-touch surface'
    ? snapshotDate
    : existing?.last_touch_snapshot_date ?? null;

  const preferred = lastTouchSnapshotDate ? 'last-touch surface' : 'event surface';
  const status = lastTouchSnapshotDate
    ? 'last_touch_ready'
    : eventSnapshotDate
      ? 'event_fallback'
      : 'last_touch_pending';

  getDb().prepare(`
    INSERT INTO funnel_attribution_status (
      product_id, snapshot_date, period, preferred_attribution, status,
      event_snapshot_date, last_touch_snapshot_date, last_touch_checked_at,
      reason, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, datetime('now'))
    ON CONFLICT(product_id, snapshot_date, period) DO UPDATE SET
      preferred_attribution=excluded.preferred_attribution,
      status=excluded.status,
      event_snapshot_date=excluded.event_snapshot_date,
      last_touch_snapshot_date=excluded.last_touch_snapshot_date,
      last_touch_checked_at=excluded.last_touch_checked_at,
      reason=excluded.reason,
      updated_at=excluded.updated_at
  `).run(
    input.product_id,
    snapshotDate,
    period,
    preferred,
    status,
    eventSnapshotDate,
    lastTouchSnapshotDate,
    status === 'event_fallback'
      ? 'last-touch not present yet; using event surface fallback'
      : 'last-touch surface available',
  );
}

export function projectFunnelToRaw(input: PanelFunnelInput): void {
  try {
    const periodDays = input.period_days ?? 7;
    const period = periodFromDays(periodDays);
    const attribution = input.attribution ?? 'last-touch surface';
    const quality = sourceQuality(attribution);
    const source = {
      productId: input.product_id,
      sourcePanel: 'funnel',
      attribution,
      sourceSnapshotDate: input.snapshot_date,
      sourcePeriodDays: periodDays,
      runId: input.run_id,
      quality,
    };

    for (const point of input.ts_funnel ?? []) {
      const metricDate = point.date.slice(0, 10);
      upsertAdditive({ ...source, metricDate, metricName: 'reach', value: point.reach });
      upsertAdditive({ ...source, metricDate, metricName: 'clicks', value: point.clicks });
      upsertAdditive({ ...source, metricDate, metricName: 'conversions', value: point.conversions });
      upsertAdditive({ ...source, metricDate, metricName: 'wishlist_adds', value: point.wishlist_adds });
    }

    for (const [metricName, value] of Object.entries({
      reach: input.reach,
      clicks: input.clicks,
      conversions: input.conversions,
      wishlist_adds: input.wishlist_adds,
      active_wishlists: input.active_wishlists,
      wishlist_additions: input.wishlist_additions,
      wishlist_purchases: input.wishlist_purchases,
      wishlist_deletions: input.wishlist_deletions,
      reach_to_click_rate: input.reach_to_click_rate,
      click_to_conversion_rate: input.click_to_conversion_rate,
      reach_to_conversion_rate: input.reach_to_conversion_rate,
    })) {
      upsertSnapshot({
        productId: input.product_id,
        snapshotDate: input.snapshot_date,
        period,
        sourcePanel: 'funnel',
        metricName,
        attribution,
        value,
        sourceSnapshotDate: input.snapshot_date,
        sourcePeriodDays: periodDays,
        runId: input.run_id,
        isCalculated: metricName.endsWith('_rate'),
      });
    }
    refreshFunnelAttributionStatus(input);
  } catch (err) {
    logger.warn(`[raw-projector] funnel ${input.product_id} ${input.snapshot_date} failed: ${err instanceof Error ? err.message : err}`);
  }
}

export function projectRevenueToRaw(input: PanelRevenueInput): void {
  try {
    const periodDays = input.period_days ?? 7;
    const period = periodFromDays(periodDays);
    const source = {
      productId: input.product_id,
      sourcePanel: 'revenue',
      sourceSnapshotDate: input.snapshot_date,
      sourcePeriodDays: periodDays,
      runId: input.run_id,
    };

    for (const point of input.ts_total_revenue ?? []) {
      const metricDate = pointDate(point);
      if (!metricDate) continue;
      if (point.type === 'refunds') {
        upsertAdditive({ ...source, metricDate, metricName: 'total_refunds', value: point.revenue });
      } else {
        upsertAdditive({ ...source, metricDate, metricName: 'gross_revenue', value: point.revenue });
      }
    }
    for (const point of input.ts_app_sales_revenue ?? []) {
      const metricDate = pointDate(point);
      if (metricDate) upsertAdditive({ ...source, metricDate, metricName: 'app_sales_revenue', value: point.value });
    }
    for (const point of input.ts_copies_sold ?? []) {
      const metricDate = pointDate(point);
      if (metricDate) upsertAdditive({ ...source, metricDate, metricName: 'copies_sold', value: point.value });
    }
    for (const point of input.ts_addon_revenue ?? []) {
      const metricDate = pointDate(point);
      if (!metricDate) continue;
      upsertAdditive({ ...source, metricDate, metricName: 'addon_revenue', value: point.revenue });
      upsertAdditive({ ...source, metricDate, metricName: 'addon_entitlements', value: point.entitlements });
    }

    for (const [metricName, value] of Object.entries({
      gross_revenue: input.gross_revenue,
      net_revenue: input.net_revenue,
      app_sales_revenue: input.app_sales_revenue,
      addon_revenue: input.addon_revenue,
      app_refunds: input.app_refunds,
      addon_refunds: input.addon_refunds,
      total_refunds: input.total_refunds,
      app_entitlements: input.app_entitlements,
      copies_sold: input.copies_sold,
      key_entitlements: input.key_entitlements,
      addon_entitlements: input.addon_entitlements,
    })) {
      upsertSnapshot({
        ...source,
        snapshotDate: input.snapshot_date,
        period,
        metricName,
        value,
      });
    }
  } catch (err) {
    logger.warn(`[raw-projector] revenue ${input.product_id} ${input.snapshot_date} failed: ${err instanceof Error ? err.message : err}`);
  }
}

export function projectEngagementToRaw(input: PanelEngagementInput): void {
  try {
    const periodDays = input.period_days ?? 7;
    const period = periodFromDays(periodDays);
    const source = {
      productId: input.product_id,
      sourcePanel: 'engagement',
      sourceSnapshotDate: input.snapshot_date,
      sourcePeriodDays: periodDays,
      runId: input.run_id,
    };

    for (const point of input.ts_growth ?? []) {
      const metricDate = point.date.slice(0, 10);
      upsertAdditive({ ...source, metricDate, metricName: 'new_users', value: point.new_users });
    }

    for (const point of input.ts_active_users ?? []) {
      upsertSnapshot({
        ...source,
        snapshotDate: point.date.slice(0, 10),
        period: 'day',
        metricName: 'active_users',
        value: point.value,
      });
    }
    for (const point of input.ts_growth ?? []) {
      const snapshotDate = point.date.slice(0, 10);
      for (const [metricName, value] of Object.entries({
        retained_7d: point.retained_7d,
        retained_30d: point.retained_30d,
        resurrected_7d: point.resurrected_7d,
        resurrected_30d: point.resurrected_30d,
      })) {
        upsertSnapshot({ ...source, snapshotDate, period: 'day', metricName, value });
      }
    }
    for (const point of input.ts_time_spent ?? []) {
      const snapshotDate = point.date.slice(0, 10);
      upsertSnapshot({ ...source, snapshotDate, period: 'day', metricName: 'avg_time_per_user_minutes', value: point.per_user_min });
      upsertSnapshot({ ...source, snapshotDate, period: 'day', metricName: 'avg_time_per_session_minutes', value: point.per_session_min });
    }

    for (const [metricName, value] of Object.entries({
      active_users: input.active_users,
      new_users: input.new_users,
      retained_7d: input.retained_7d,
      retained_30d: input.retained_30d,
      resurrected_7d: input.resurrected_7d,
      resurrected_30d: input.resurrected_30d,
      avg_time_per_user_minutes: input.avg_time_per_user_minutes,
      avg_time_per_session_minutes: input.avg_time_per_session_minutes,
    })) {
      upsertSnapshot({
        ...source,
        snapshotDate: input.snapshot_date,
        period,
        metricName,
        value,
        isCalculated: metricName.startsWith('avg_'),
      });
    }
  } catch (err) {
    logger.warn(`[raw-projector] engagement ${input.product_id} ${input.snapshot_date} failed: ${err instanceof Error ? err.message : err}`);
  }
}

export function getPreferredFunnelAttribution(productId: string, snapshotDate: string, period: Period): 'event surface' | 'last-touch surface' {
  const row = getDb().prepare(`
    SELECT preferred_attribution
    FROM funnel_attribution_status
    WHERE product_id=? AND snapshot_date=? AND period=?
  `).get(productId, snapshotDate, period) as { preferred_attribution?: 'event surface' | 'last-touch surface' } | undefined;
  return row?.preferred_attribution ?? 'last-touch surface';
}

export function rawMetricContract(): {
  additive: string[];
  snapshots: string[];
} {
  return {
    additive: [
      'funnel.reach',
      'funnel.clicks',
      'funnel.conversions',
      'funnel.wishlist_adds',
      'engagement.new_users',
      'revenue.gross_revenue',
      'revenue.net_revenue',
      'revenue.total_refunds',
      'revenue.app_sales_revenue',
      'revenue.addon_revenue',
      'revenue.copies_sold',
      'revenue.addon_entitlements',
    ],
    snapshots: [
      'funnel.* weekly/monthly scalar values',
      'engagement.active_users',
      'engagement.retained_7d',
      'engagement.retained_30d',
      'engagement.resurrected_7d',
      'engagement.resurrected_30d',
      'engagement.avg_time_per_user_minutes',
      'engagement.avg_time_per_session_minutes',
      'revenue weekly/monthly period KPIs',
    ],
  };
}
