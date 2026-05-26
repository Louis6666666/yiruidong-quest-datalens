import type { CsvDownload } from '@scraper/analyticsCsvClient';
import { parseCsv, parseInteger, parseMoney, parsePercent } from '@scraper/csvUtils';
import type { FunnelAttribution } from '@scraper/analyticsCsvClient';
import { logger } from '@config/logger';
import type { PanelRawData } from '../types';
import type { RetentionData } from '../../types/panels';

export function mapFunnelCsv(
  downloads: CsvDownload[],
  attribution: FunnelAttribution = 'last-touch surface',
): PanelRawData {
  // Monthly mode short-circuit. Funnel monthly is currently a no-op upstream
  // in downloadFunnelCsvs (Phase 1.5 will add DOM totals scrape); guard here
  // so the early-return doesn't trigger 9 misleading "expected CSV not found"
  // warnings.
  if (downloads.length === 0) return { attribution } as PanelRawData;
  const surfaces = rows(downloads, 'funnel_events_by_surface_totals', ['Surface', 'Reach', 'Clicks', 'Conversions']);
  const surfaceRates = rows(downloads, 'funnel_events_by_surface_conversion_rates', ['Surface', 'Reach to click rate', 'Click to conversion rate']);
  const reachTs = rows(downloads, 'funnel_time_series_reach');
  const clicksTs = rows(downloads, 'funnel_time_series_clicks');
  const conversionsTs = rows(downloads, 'funnel_time_series_conversions');
  const wishlistAddsTs = rows(downloads, 'funnel_time_series_app_adds_to_wishlist');
  const conversionTs = rows(downloads, 'funnel_conversion_time_series_unique_clicks');
  const wishlist90dTs = rows(downloads, 'funnel_conversion_time_series_wishlist_90d');
  const wishlistTs = rows(downloads, 'funnel_wishlist_time_series');

  // Derive top-level scalars from the "All" row in surface_totals/rates
  const allTotals = surfaces.find(r => r.Surface?.toLowerCase() === 'all');
  const allRates = surfaceRates.find(r => r.Surface?.toLowerCase() === 'all');

  // Fallback to summing the time-series when the surface_totals CSV is
  // missing the absolute columns (the "rates content under totals label"
  // bug fixed 2026-04-30 — the tab-click guard catches it at scrape time,
  // but old captures and any future regression land here).
  const reachFromTotals = parseInteger(allTotals?.Reach);
  const clicksFromTotals = parseInteger(allTotals?.Clicks);
  const conversionsFromTotals = parseInteger(allTotals?.Conversions);
  const wishlistAddsFromTotals = parseInteger(allTotals?.['App adds to wishlist']);
  const totalsHasAbsolutes = reachFromTotals != null && clicksFromTotals != null;
  if (!totalsHasAbsolutes) {
    logger.warn(
      `[funnel] surface_totals missing absolute columns (got: ${Object.keys(allTotals ?? {}).join(',')}) — falling back to time-series sums`,
    );
  }
  const reach = reachFromTotals ?? sumInteger(reachTs, 'Reach');
  const clicks = clicksFromTotals ?? sumInteger(clicksTs, 'Clicks');
  const conversions = conversionsFromTotals ?? sumInteger(conversionsTs, 'Conversions');
  const wishlistAdds = wishlistAddsFromTotals ?? sumInteger(wishlistAddsTs, 'App adds to wishlist');

  return {
    attribution,
    delay_days: 3,
    reach,
    clicks,
    conversions,
    wishlist_adds: wishlistAdds,
    reach_to_click_rate: parsePercent(allRates?.['Reach to click rate']) ?? null,
    click_to_conversion_rate: parsePercent(allRates?.['Click to conversion rate']) ?? null,
    reach_to_conversion_rate: parsePercent(allRates?.['Reach to conversion rate']) ?? null,
    active_wishlists: lastInteger(wishlistTs, 'Active wishlists'),
    wishlist_additions: sumInteger(wishlistTs, 'Additions'),
    wishlist_purchases: sumInteger(wishlistTs, 'Purchases'),
    wishlist_deletions: sumInteger(wishlistTs, 'Deletions'),
    surface_totals: surfaces.map(row => ({
      surface: row.Surface,
      reach: parseInteger(row.Reach) ?? 0,
      clicks: parseInteger(row.Clicks) ?? 0,
      conversions: parseInteger(row.Conversions) ?? 0,
      wishlist: parseInteger(row['App adds to wishlist']) ?? 0,
    })),
    surface_rates: surfaceRates.map(row => ({
      surface: row.Surface,
      reach_to_click: parsePercent(row['Reach to click rate']) ?? 0,
      click_to_conversion: parsePercent(row['Click to conversion rate']) ?? 0,
    })),
    ts_funnel: mergeByDate([
      ['reach', reachTs, 'Reach'],
      ['clicks', clicksTs, 'Clicks'],
      ['conversions', conversionsTs, 'Conversions'],
      ['wishlist_adds', wishlistAddsTs, 'App adds to wishlist'],
    ]),
    ts_conversion: conversionTs.map(row => ({
      date: row.Date,
      click_to_wishlist_rate: parsePercent(row['Click-to-wishlist rate']),
      click_to_conversion_rate: parsePercent(row['Click-to-conversion rate']),
    })),
    ts_wishlist_90d: wishlist90dTs.map(row => ({
      date: row.Date,
      value: parsePercent(row['Conversion from wishlist rate in last 90 days']) ?? 0,
    })),
    ts_wishlist: wishlistTs.map(row => ({
      date: row.Date,
      active: parseInteger(row['Active wishlists']) ?? 0,
      additions: parseInteger(row.Additions) ?? 0,
      purchases: parseInteger(row.Purchases) ?? 0,
      deletions: parseInteger(row.Deletions) ?? 0,
    })),
  };
}

export function mapRevenueCsv(downloads: CsvDownload[]): PanelRawData {
  // Monthly path passes 0 CSVs by design (Meta's monthly view returns
  // aggregated CSVs that don't fit our per-day schema; KPIs come from DOM).
  // Short-circuit to avoid emitting 9 "expected CSV ... not found" warnings.
  if (downloads.length === 0) return {};
  const totalRevenue = rows(downloads, 'revenue_total_revenue', ['Date', 'Revenue (USD)']);
  const entitlements = rows(downloads, 'revenue_app_entitlements', ['Date', 'Entitlement Grant Count']);
  const addonRevenue = rows(downloads, 'revenue_addon_revenue_usd', ['Date', 'Revenue (USD)']);
  const addonEntitlements = rows(downloads, 'revenue_addon_entitlements');
  const addonItems = rows(downloads, 'revenue_addon_items');

  // Paid product CSVs (empty arrays for free_iap products)
  const appSalesRevenue = rows(downloads, 'revenue_app_sales_revenue');
  const copiesSold = rows(downloads, 'revenue_copies_sold');
  const refunds = rows(downloads, 'revenue_refunds');
  const refundsByReason = rows(downloads, 'revenue_refunds_by_reason');

  const result: PanelRawData = {
    total_revenue: sumMoney(totalRevenue, 'Revenue (USD)'),
    total_refunds: sumMoney(totalRevenue, 'Refunds (USD)'),
    addon_revenue: sumMoney(addonRevenue, 'Revenue (USD)'),
    total_entitlements: sumInteger(addonRevenue, 'Entitlements'),
    ts_total_revenue: totalRevenue.map(row => {
      const isRefund = row['Revenue type']?.toLowerCase().includes('refund');
      return {
        date: row.Date,
        type: isRefund ? 'refunds' : 'purchases',
        revenue: isRefund
          ? parseMoney(row['Refunds (USD)']) ?? 0
          : parseMoney(row['Revenue (USD)']) ?? 0,
      };
    }),
    ts_entitlement_grants: entitlements.map(row => ({
      date: row.Date,
      grant_reason: row['Grant reason'],
      count: parseInteger(row['Entitlement Grant Count']) ?? 0,
    })),
    ts_addon_revenue: addonRevenue.map(row => ({
      date: row.Date,
      revenue: parseMoney(row['Revenue (USD)']) ?? 0,
      entitlements: parseInteger(row.Entitlements) ?? 0,
    })),
    ts_addon_entitlements: addonEntitlements.map(row => ({
      date: row.Date,
      value: parseInteger(row.Entitlements) ?? 0,
    })),
    addon_items: addonItems.map(row => ({
      item: row['Add-on content item'],
      revenue: parseMoney(row['Revenue (USD)']) ?? 0,
      entitlements: parseInteger(row.Entitlements) ?? undefined,
      first_time: parseInteger(row['First time entitlements']) ?? undefined,
    })),
  };

  // Paid product fields
  if (appSalesRevenue.length) {
    result.app_sales_revenue = sumMoney(appSalesRevenue, 'Revenue (USD)');
    result.ts_app_sales_revenue = appSalesRevenue.map(row => ({
      date: row.Date,
      value: parseMoney(row['Revenue (USD)']) ?? 0,
    }));
  }
  if (copiesSold.length) {
    result.ts_copies_sold = copiesSold.map(row => ({
      date: row.Date,
      value: parseInteger(row['Copies sold'] ?? row['Copies']) ?? 0,
    }));
  }
  if (refunds.length) {
    result.total_refunds = sumMoney(refunds, 'Refunds (USD)') || result.total_refunds;
    result.ts_refunds = refunds.map(row => ({
      date: row.Date,
      value: parseMoney(row['Refunds (USD)']) ?? 0,
    }));
  }
  if (refundsByReason.length) {
    result.ts_refunds_by_reason = refundsByReason.map(row => ({
      reason: row['Refund reason'] ?? row.Reason ?? '',
      revenue: parseMoney(row['Revenue Lost (USD)']) ?? 0,
    }));
  }

  return result;
}

export function mapAddonContentCsv(downloads: CsvDownload[]): PanelRawData {
  // Monthly mode short-circuit (see mapRevenueCsv for rationale).
  if (downloads.length === 0) return {};
  const entitlements = rows(downloads, 'addon_time_series_entitlements');
  const firstRecurring = rows(downloads, 'addon_time_series_first_time_vs_recurring');
  const arpu = rows(downloads, 'addon_time_series_arpu');
  const arppu = rows(downloads, 'addon_time_series_arppu');
  const sources = rows(downloads, 'addon_entitlement_sources');
  const items = rows(downloads, 'addon_items');

  const firstTimeRows = firstRecurring.filter(r => r['Entitlement type']?.toLowerCase().includes('first'));
  const bundleRows = rows(downloads, 'addon_time_series_bundles').filter(row => row.Date);

  return {
    total_revenue: sumMoney(entitlements, 'Revenue (USD)'),
    total_entitlements: sumInteger(entitlements, 'Entitlements'),
    first_time_entitlements: sumInteger(firstTimeRows, 'Entitlements'),
    total_bundles: sumInteger(bundleRows, 'Entitlements from Bundles') || sumInteger(bundleRows, 'Bundles') || sumInteger(bundleRows, 'Entitlements'),
    ts_entitlements: entitlements.map(row => ({
      date: row.Date,
      value: parseInteger(row.Entitlements) ?? 0,
    })),
    ts_bundles: rows(downloads, 'addon_time_series_bundles')
      .filter(row => row.Date) // skip rows without Date (wrong CSV content)
      .map(row => ({
        date: row.Date,
        value: parseInteger(row['Entitlements from Bundles'] ?? row.Bundles ?? row.Entitlements) ?? 0,
      })),
    ts_first_time_vs_recurring: groupFirstRecurring(firstRecurring),
    arpu: lastMoney(arpu, 'Average revenue per user (USD)'),
    arppu: lastMoney(arppu, 'Average revenue per paying user (USD)'),
    ts_arpu: arpu.map(row => ({ date: row.Date, value: parseMoney(row['Average revenue per user (USD)']) ?? 0 })),
    ts_arppu: arppu.map(row => ({ date: row.Date, value: parseMoney(row['Average revenue per paying user (USD)']) ?? 0 })),
    entitlement_sources: sources.map(row => ({
      source: row.Source,
      revenue: parseMoney(row['Revenue (USD)']) ?? 0,
      entitlements: parseInteger(row.Entitlements) ?? 0,
    })),
    addon_items: items.map(row => ({
      item: row['Add-on content item'],
      revenue: parseMoney(row['Revenue (USD)']) ?? 0,
      entitlements: parseInteger(row.Entitlements) ?? 0,
      first_time: parseInteger(row['First time entitlements']) ?? 0,
    })),
  };
}

export function mapEngagementCsv(downloads: CsvDownload[]): PanelRawData {
  // Monthly mode short-circuit (see mapRevenueCsv for rationale).
  if (downloads.length === 0) return {};
  const activeUsers = rows(downloads, 'engagement_active_users_daily', ['Date', 'Active users']);
  const newUsers = rows(downloads, 'engagement_growth_new_users_previous_30_days');
  const retained7d = rows(downloads, 'engagement_growth_retained_users_previous_7_days');
  const retained30d = rows(downloads, 'engagement_growth_retained_users_previous_30_days');
  const resurrected7d = rows(downloads, 'engagement_growth_resurrected_users_previous_7_days');
  const resurrected30d = rows(downloads, 'engagement_growth_resurrected_users_previous_30_days');
  const timeUser = rows(downloads, 'engagement_average_time_spent_per_user');
  const timeSession = rows(downloads, 'engagement_average_time_spent_per_session');
  const retentionWeekly7 = rows(downloads, 'engagement_retention_weekly_seven_days');
  const retentionWeekly30 = rows(downloads, 'engagement_retention_weekly_thirty_days');
  const retentionMonthly7 = rows(downloads, 'engagement_retention_monthly_seven_days');
  const retentionMonthly30 = rows(downloads, 'engagement_retention_monthly_thirty_days');

  return {
    active_users: sumInteger(activeUsers, 'Active users'),
    new_users: sumInteger(newUsers, 'New users'),
    retained_7d: sumInteger(retained7d, 'Retained users'),
    retained_30d: sumInteger(retained30d, 'Retained users'),
    resurrected_7d: sumInteger(resurrected7d, 'Resurrected users'),
    resurrected_30d: sumInteger(resurrected30d, 'Resurrected users'),
    avg_time_per_user_minutes: average(timeUser, 'Average Time Spent per User (minutes)'),
    avg_time_per_session_minutes: average(timeSession, 'Average Time Spent per Session (minutes)'),
    ts_active_users: activeUsers.map(row => ({ date: row.Date, value: parseInteger(row['Active users']) ?? 0 })),
    ts_growth: mergeByDate([
      ['new_users', newUsers, 'New users'],
      ['retained_7d', retained7d, 'Retained users'],
      ['retained_30d', retained30d, 'Retained users'],
      ['resurrected_7d', resurrected7d, 'Resurrected users'],
      ['resurrected_30d', resurrected30d, 'Resurrected users'],
    ]),
    ts_time_spent: mergeByDate([
      ['per_user_min', timeUser, 'Average Time Spent per User (minutes)'],
      ['per_session_min', timeSession, 'Average Time Spent per Session (minutes)'],
    ]),
    retention_weekly_7d: buildRetention(7, 7, retentionWeekly7),
    retention_weekly_30d: buildRetention(7, 30, retentionWeekly30),
    retention_monthly_7d: buildRetention(30, 7, retentionMonthly7),
    retention_monthly_30d: buildRetention(30, 30, retentionMonthly30),
  };
}

function buildRetention(cohortSize: number, windowSize: number, csvRows: Record<string, string>[]): RetentionData | undefined {
  if (!csvRows.length) return undefined;
  return {
    cohort_size: cohortSize,
    window_size: windowSize,
    cohorts: csvRows.map(row => ({
      cohort_date: row.Cohort,
      new_users: parseInteger(row['New users']) ?? 0,
      windows: [{
        window: parseInteger(row['Windows Since Initial Activity']) ?? 0,
        retention_pct: parsePercent(row['Retention (%)']) ?? 0,
      }],
    })),
  };
}

function rows(downloads: CsvDownload[], label: string, requiredColumns?: string[]) {
  const download = downloads.find(item => item.label === label);
  if (!download) {
    logger.warn(`[csvMapper] expected CSV "${label}" not found in scrape downloads`);
    return [];
  }
  const parsed = parseCsv(download.content);
  if (parsed.length === 0) {
    logger.warn(`[csvMapper] CSV "${label}" parsed to zero rows (empty body or header-only)`);
    return parsed;
  }
  if (requiredColumns?.length) {
    const present = new Set(Object.keys(parsed[0]));
    const missing = requiredColumns.filter(col => !present.has(col));
    if (missing.length) {
      logger.warn(`[csvMapper] CSV "${label}" missing expected columns: ${missing.join(', ')} (have: ${Array.from(present).join(', ')})`);
    }
  }
  return parsed;
}

function firstRow(downloads: CsvDownload[], label: string) {
  return rows(downloads, label)[0];
}

function sumInteger(rows: Record<string, string>[], key: string): number {
  return rows.reduce((total, row) => total + (parseInteger(row[key]) ?? 0), 0);
}

function sumMoney(rows: Record<string, string>[], key: string): number {
  return rows.reduce((total, row) => total + (parseMoney(row[key]) ?? 0), 0);
}

function lastInteger(rows: Record<string, string>[], key: string): number | null {
  const last = [...rows].reverse().find(row => parseInteger(row[key]) !== undefined);
  return last ? parseInteger(last[key]) ?? null : null;
}

function lastMoney(rows: Record<string, string>[], key: string): number | null {
  const last = [...rows].reverse().find(row => parseMoney(row[key]) !== undefined);
  return last ? parseMoney(last[key]) ?? null : null;
}

function average(rows: Record<string, string>[], key: string): number | null {
  const values = rows.map(row => parseMoney(row[key])).filter((value): value is number => value !== undefined);
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function mergeByDate(series: Array<[string, Record<string, string>[], string]>): any[] {
  const byDate = new Map<string, Record<string, any>>();

  for (const [targetKey, rows, sourceKey] of series) {
    for (const row of rows) {
      const date = row.Date;
      if (!date) continue;
      const item = byDate.get(date) ?? { date };
      item[targetKey] = sourceKey.toLowerCase().includes('rate')
        ? parsePercent(row[sourceKey]) ?? 0
        : parseNumberLike(row[sourceKey]);
      byDate.set(date, item);
    }
  }

  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function parseNumberLike(value: string | undefined): number {
  return parseInteger(value) ?? parseMoney(value) ?? 0;
}

function groupFirstRecurring(rows: Record<string, string>[]): any[] {
  const byDate = new Map<string, { date: string; recurring: number; first_time: number }>();

  for (const row of rows) {
    const date = row.Date;
    if (!date) continue;
    const item = byDate.get(date) ?? { date, recurring: 0, first_time: 0 };
    const entitlements = parseInteger(row.Entitlements) ?? 0;
    if (row['Entitlement type']?.toLowerCase().includes('first')) {
      item.first_time += entitlements;
    } else {
      item.recurring += entitlements;
    }
    byDate.set(date, item);
  }

  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}
