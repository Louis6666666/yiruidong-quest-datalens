/**
 * Full-history backfill orchestrator.
 *
 * Drives ScrapingWorker in panel-first mode (panel-outer-loop, date-inner)
 * across a product's complete weekly + monthly history from a given start
 * date. Relies on the existing `runForProductDateRanges` machinery — the
 * in-page date switch in `openAnalyticsPanel` keeps the date picker
 * within the same panel session, so one full product backfill issues
 * roughly 5 page.gotos total (one per panel) regardless of how many
 * weeks/months are in the range.
 *
 * No fake "human rest" pauses between weeks or panels — the underlying
 * click cadence inside setAnalyticsDateRange already paces input to
 * physical-human speed. Cooldown after a real 429 is a separate path
 * and stays.
 */
import fs from 'fs';
import path from 'path';
import { logger } from '@config/logger';
import { ScrapingWorker } from './scrapingWorker';
import { ProductModel } from '@models/productModel';
import { addDays, formatDate, parseLocalDate, type FunnelAttribution } from '@scraper/analyticsCsvClient';
import type { ProductDateRange } from '../scripts/backfillPlanner';

const PROGRESS_DIR = path.resolve(process.cwd(), 'data', 'full_backfill');

export interface FullBackfillProgress {
  productId: string;
  productName?: string;
  startDate: string;
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'partial' | 'completed' | 'failed' | 'aborted';
  totalWeeks: number;
  totalMonths: number;
  /** Last range the orchestrator was working on when it last wrote progress. */
  currentRange?: { startDate: string; endDate: string; periodDays: number };
  lastError?: string;
  /**
   * Wallclock duration in ms — set when status leaves 'running'.
   */
  elapsedMs?: number;
  /**
   * Per-panel summary populated from the worker's escalation state.
   * Useful for spotting "product has no data for this panel" vs "fully OK".
   */
  panelStatus?: Record<string, import('./types').PanelStatus>;
  /**
   * Detailed failure points (panel/attribution/date/reason/detail).
   * Cap to 100 most recent to keep file size sane.
   */
  failurePoints?: import('./types').FailurePoint[];
}

function ensureProgressDir(): void {
  if (!fs.existsSync(PROGRESS_DIR)) {
    fs.mkdirSync(PROGRESS_DIR, { recursive: true });
  }
}

function progressPath(productId: string): string {
  return path.join(PROGRESS_DIR, `${productId}.json`);
}

function writeProgress(p: FullBackfillProgress): void {
  ensureProgressDir();
  const tmp = progressPath(p.productId) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2));
  fs.renameSync(tmp, progressPath(p.productId));
}

export function readProgress(productId: string): FullBackfillProgress | null {
  const fp = progressPath(productId);
  if (!fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf8')) as FullBackfillProgress;
  } catch (err) {
    logger.warn(`[fullBackfill] progress file unreadable for ${productId}: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/**
 * Build the list of natural Mon–Sun weeks from `startDate` (inclusive,
 * rounded forward to the next Monday if mid-week) up to the last completed
 * week ending on or before today.
 */
function buildWeekRanges(startDate: string, today: Date = new Date()): ProductDateRange[] {
  const start = parseLocalDate(startDate);
  if (!start) throw new Error(`Invalid startDate: ${startDate}`);

  // Roll start forward to the Monday on/after `start`.
  const dow = start.getDay(); // 0=Sun..6=Sat
  const daysToMonday = dow === 0 ? 1 : (dow === 1 ? 0 : 8 - dow);
  const firstMonday = addDays(start, daysToMonday);

  // Last completed week: most recent Mon–Sun whose Sunday is on or before today.
  const todayLocal = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const todayDow = todayLocal.getDay();
  const daysSinceLastSunday = todayDow === 0 ? 7 : todayDow;
  const lastSunday = addDays(todayLocal, -daysSinceLastSunday);

  const ranges: ProductDateRange[] = [];
  let monday = firstMonday;
  while (monday <= lastSunday) {
    const sunday = addDays(monday, 6);
    if (sunday > lastSunday) break;
    ranges.push({
      startDate: formatDate(monday),
      endDate: formatDate(sunday),
      label: `week ${formatDate(monday)}..${formatDate(sunday)}`,
    });
    monday = addDays(monday, 7);
  }
  return ranges;
}

/**
 * Group a week into the calendar month containing its end-Sunday. Cross-month
 * weeks (Mon in one month, Sun in next) belong to the Sun's month — that's
 * the "snapshot_date" Meta itself indexes on.
 */
function weekMonthKey(week: ProductDateRange): string {
  return week.endDate.slice(0, 7); // "YYYY-MM"
}

/**
 * Interleave weeks and months chronologically by month group: for each
 * month in the months list, emit all weeks whose end-Sunday falls in that
 * month, then the month itself. Any trailing weeks beyond the last full
 * month (current calendar month, no month entry yet) are appended at the end.
 */
function interleaveWeeksAndMonths(
  weeks: ProductDateRange[],
  months: ProductDateRange[],
): ProductDateRange[] {
  const byMonth = new Map<string, ProductDateRange[]>();
  for (const w of weeks) {
    const key = weekMonthKey(w);
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key)!.push(w);
  }
  const out: ProductDateRange[] = [];
  const consumedKeys = new Set<string>();
  for (const m of months) {
    const monthKey = m.startDate.slice(0, 7);
    consumedKeys.add(monthKey);
    const monthWeeks = byMonth.get(monthKey) ?? [];
    out.push(...monthWeeks, m);
  }
  // Trailing weeks belonging to a month that's not yet "completed" (no entry
  // in months[]) — append at end in chronological order.
  for (const w of weeks) {
    if (!consumedKeys.has(weekMonthKey(w))) out.push(w);
  }
  return out;
}

/**
 * Build natural months (1st–last-of-month) from the calendar month containing
 * `startDate` to the most recently completed calendar month.
 */
function buildMonthRanges(startDate: string, today: Date = new Date()): ProductDateRange[] {
  const start = parseLocalDate(startDate);
  if (!start) throw new Error(`Invalid startDate: ${startDate}`);

  // Round start back to the 1st of its month.
  let cursor = new Date(start.getFullYear(), start.getMonth(), 1);

  // Last completed month is the month ending strictly before today's 1st.
  const todayFirst = new Date(today.getFullYear(), today.getMonth(), 1);

  const ranges: ProductDateRange[] = [];
  while (cursor < todayFirst) {
    const lastDay = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0); // day 0 of next month
    ranges.push({
      startDate: formatDate(cursor),
      endDate: formatDate(lastDay),
      label: `month ${formatDate(cursor)}..${formatDate(lastDay)}`,
    });
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
  }
  return ranges;
}

export interface FullBackfillOptions {
  productId: string;
  startDate: string;
  /**
   * Funnel attributions to scrape. Default both surfaces; last-touch is
   * filtered to weeks ≥ 2025-12-01 by the existing floor in scrapingWorker.
   */
  funnelAttributions?: FunnelAttribution[];
  /**
   * Cap the total (weeks + months) ranges to the first N entries (oldest first).
   * Useful for short observable smoke runs. Default: no cap.
   */
  maxRanges?: number;
  /**
   * Re-scrape ranges even when already in DB. Default false. Set true for
   * smoke tests where the target dates are already filled.
   */
  forceRecollect?: boolean;
}

/**
 * Kick off a full backfill for one product. Awaits completion — callers in
 * an HTTP context should fire-and-forget without awaiting so the request
 * returns immediately.
 */
export async function runProductFullBackfill(opts: FullBackfillOptions): Promise<FullBackfillProgress> {
  const { productId, startDate } = opts;
  const product = ProductModel.findById(productId);
  if (!product) throw new Error(`Product not found: ${productId}`);

  const today = new Date();
  const weeks = buildWeekRanges(startDate, today);
  const months = buildMonthRanges(startDate, today);

  // Interleave so each month group is: [weeks ending in that month] then the
  // month itself. Rationale: Meta's date picker takes longer to switch to a
  // monthly range than between consecutive weekly ranges (operator's empirical
  // note). Doing 4 weeks → that month → next 4 weeks → next month avoids
  // jumping back to the start of the range to do all months after all weeks
  // are done.
  let combined: ProductDateRange[] = interleaveWeeksAndMonths(weeks, months);
  if (opts.maxRanges && opts.maxRanges > 0) {
    combined = combined.slice(0, opts.maxRanges);
    logger.info(`[fullBackfill] ${productId} capped to first ${combined.length} ranges (maxRanges=${opts.maxRanges})`);
  }

  const startedAt = new Date().toISOString();
  const runStart = Date.now();
  const initialProgress: FullBackfillProgress = {
    productId,
    productName: product.name,
    startDate,
    startedAt,
    status: 'running',
    totalWeeks: weeks.length,
    totalMonths: months.length,
  };
  writeProgress(initialProgress);

  logger.info(
    `[fullBackfill] ${productId} (${product.name}) starting: ${weeks.length} weeks + ${months.length} months from ${startDate}`,
  );

  try {
    const results = await ScrapingWorker.run({
      productIds: [productId],
      productDateRanges: [{ productId, dateRanges: combined }],
      funnelAttributions: opts.funnelAttributions,
      skipInterTaskHumanPause: true,
      preserveOrder: true,
      forceRecollect: opts.forceRecollect,
    });

    const productResult = results[0];
    // Map ScrapingWorker status to backfill semantic status:
    //   success → completed (all panel-week results succeeded)
    //   partial → partial (some succeeded, some failed — likely Meta data
    //             quirk like missing CSVs for one attribution, not a stop signal)
    //   failed → failed (everything failed; usually 429 or auth)
    let finalStatus: FullBackfillProgress['status'];
    if (productResult?.status === 'success') finalStatus = 'completed';
    else if (productResult?.status === 'partial') finalStatus = 'partial';
    else finalStatus = 'failed';

    const finalProgress: FullBackfillProgress = {
      ...initialProgress,
      status: finalStatus,
      finishedAt: new Date().toISOString(),
      elapsedMs: Date.now() - runStart,
      panelStatus: productResult?.panelStatus,
      // Cap failurePoints to the last 100 entries to keep the file size
      // bounded for ops/UI consumption. Most useful entries are recent.
      failurePoints: productResult?.failurePoints?.slice(-100),
    };
    writeProgress(finalProgress);

    logger.info(
      `[fullBackfill] ${productId} ${finalStatus}: ${productResult?.panels?.filter(p => p.success).length}/${productResult?.panels?.length} panel-week results in ${finalProgress.elapsedMs}ms`,
    );
    return finalProgress;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errProgress: FullBackfillProgress = {
      ...initialProgress,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      elapsedMs: Date.now() - runStart,
      lastError: message,
    };
    writeProgress(errProgress);
    logger.error(`[fullBackfill] ${productId} aborted: ${message}`);
    throw err;
  }
}

/** Lightweight planning helper for the API endpoint to validate input. */
export function planFullBackfill(startDate: string, today: Date = new Date()):
  {
    weeks: number;
    months: number;
    total: number;
    sample: { firstWeek?: ProductDateRange; lastWeek?: ProductDateRange; firstMonth?: ProductDateRange; lastMonth?: ProductDateRange };
    sequencePreview: Array<{ kind: 'week' | 'month'; startDate: string; endDate: string }>;
  } {
  const weeks = buildWeekRanges(startDate, today);
  const months = buildMonthRanges(startDate, today);
  const interleaved = interleaveWeeksAndMonths(weeks, months);
  return {
    weeks: weeks.length,
    months: months.length,
    total: interleaved.length,
    sample: {
      firstWeek: weeks[0],
      lastWeek: weeks[weeks.length - 1],
      firstMonth: months[0],
      lastMonth: months[months.length - 1],
    },
    sequencePreview: interleaved.slice(0, 12).map(r => {
      const days = Math.round((new Date(r.endDate + 'T00:00:00').getTime() - new Date(r.startDate + 'T00:00:00').getTime()) / 86400000) + 1;
      return { kind: days >= 28 ? 'month' : 'week', startDate: r.startDate, endDate: r.endDate };
    }),
  };
}
