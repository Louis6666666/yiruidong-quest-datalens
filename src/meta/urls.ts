/**
 * Pure URL + date-range helpers for Meta Horizon analytics dashboard.
 *
 * No DOM. No browser. No side effects beyond env reads. Safe to import from
 * any orchestrator (weekly / monthly / lifecycle) without pulling in Playwright.
 *
 * Sourced from src/scraper/analyticsCsvClient.ts — extracted unchanged on
 * 2026-05-20 as part of the meta/* split. The behavior is identical.
 */

import { env } from '@config/env';

export type PanelPath = 'overview' | 'funnel' | 'revenue' | 'add-on-content' | 'user-engagement';

export interface AnalyticsDateRange {
  /** Inclusive start date, YYYY-MM-DD. */
  startDate: string;
  /** Inclusive end date, YYYY-MM-DD. */
  endDate: string;
  /** Meta Analytics uses an exclusive end query date. */
  endExclusiveDate: string;
  /** Snapshot date stored in panel tables. */
  snapshotDate: string;
  periodDays: number;
}

export interface AnalyticsDateRangeInput {
  startDate?: string;
  endDate?: string;
}

// ── Date helpers ────────────────────────────────────────────────────────────

export function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function parseLocalDate(value: string): Date | null {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return formatDate(date) === value ? date : null;
}

export function diffDays(start: Date, end: Date): number {
  const dayMs = 24 * 60 * 60 * 1000;
  return Math.round((end.getTime() - start.getTime()) / dayMs);
}

// ── URL builders ────────────────────────────────────────────────────────────

/**
 * Build the direct URL to a product/panel, with date params for picker positioning.
 *
 * The `?start/?end/?preset=custom` query string serves ONE purpose: it makes
 * the in-page calendar widget open already focused on the target month, so
 * setAnalyticsDateRange doesn't have to walk the "previous-month" arrow
 * dozens of times when backfilling old weeks. The picker label is updated
 * accordingly.
 *
 * Important caveat: these URL params DO NOT trigger Meta to actually refresh
 * the chart data or alter what the CSV download endpoint serves. That refresh
 * happens only when the in-page picker → Apply is invoked. Callers must still
 * call setAnalyticsDateRange after navigation — openAnalyticsPanel does this
 * unconditionally as of 2026-05-22.
 */
export function getAnalyticsPanelUrl(
  productId: string,
  panel?: PanelPath,
  dateRange?: AnalyticsDateRangeInput,
): string {
  const base = `https://developers.meta.com/horizon/manage/applications/${encodeURIComponent(productId)}/analytics`;
  const path = !panel || panel === 'overview' ? `${base}/` : `${base}/${panel}/`;
  const range = getAnalyticsDateRange(dateRange);
  const params = new URLSearchParams({
    start: range.startDate,
    end: range.endExclusiveDate,
    preset: 'custom',
  });
  return `${path}?${params.toString()}`;
}

export function getAnalyticsDateRange(
  dateRange?: AnalyticsDateRangeInput,
  now = new Date(),
): AnalyticsDateRange {
  const configuredStart = dateRange?.startDate ?? env.SCRAPER_START_DATE;
  const configuredEnd = dateRange?.endDate ?? env.SCRAPER_END_DATE;

  if (configuredStart && configuredEnd) {
    const start = parseLocalDate(configuredStart);
    const end = parseLocalDate(configuredEnd);
    if (!start || !end || end < start) {
      throw new Error(`Invalid analytics date range: ${configuredStart} to ${configuredEnd}`);
    }

    return {
      startDate: formatDate(start),
      endDate: formatDate(end),
      endExclusiveDate: formatDate(addDays(end, 1)),
      snapshotDate: formatDate(end),
      periodDays: diffDays(start, end) + 1,
    };
  }

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysSinceMonday = (today.getDay() + 6) % 7;
  const thisWeekMonday = addDays(today, -daysSinceMonday);
  const previousMonday = addDays(thisWeekMonday, -7);
  const previousSunday = addDays(thisWeekMonday, -1);

  return {
    startDate: formatDate(previousMonday),
    endDate: formatDate(previousSunday),
    endExclusiveDate: formatDate(thisWeekMonday),
    snapshotDate: formatDate(previousSunday),
    periodDays: 7,
  };
}

// ── URL parsers ─────────────────────────────────────────────────────────────

export function isCurrentAnalyticsPanel(currentUrl: string, productId: string, panel: PanelPath): boolean {
  try {
    const url = new URL(currentUrl);
    const pathname = decodeURIComponent(url.pathname).replace(/\/+$/, '');
    const basePath = `/horizon/manage/applications/${productId}/analytics`;
    if (panel === 'overview') {
      return pathname === basePath;
    }
    return pathname === `${basePath}/${panel}`;
  } catch {
    return false;
  }
}

export function isCurrentAnalyticsDateRange(currentUrl: string, range: AnalyticsDateRange): boolean {
  try {
    const url = new URL(currentUrl);
    return url.searchParams.get('start') === range.startDate
      && url.searchParams.get('end') === range.endExclusiveDate;
  } catch {
    return false;
  }
}
