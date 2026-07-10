import * as fs from 'fs';
import * as path from 'path';
import { logger } from '@config/logger';
import { ScrapingWorker, getScrapingWorkerStatus } from './scrapingWorker';
import { SchedulerConfigModel } from '@models/schedulerConfigModel';
import { SchedulerTaskModel, type SchedulerTask } from '@models/schedulerTaskModel';
import { ProductModel } from '@models/productModel';
import { RateLimitError } from '@scraper/rateLimit';
import { getCooldownState } from '@scraper/pacing';
import { addDays, formatDate, parseLocalDate } from '@scraper/analyticsCsvClient';
import type { FunnelAttribution } from '@scraper/analyticsCsvClient';
import { getDb } from '@config/database';

const BACKFILL_QUEUE_PATH = process.env.BACKFILL_QUEUE_PATH
  ?? path.resolve(process.cwd(), 'data/backfill_queue.json');

/**
 * Backfill ticks fight the scheduler for the same products and the same Meta
 * session. While a backfill campaign is in flight (queue non-empty) we
 * suppress scheduled runs — the backfill will catch the latest week
 * naturally as it processes the queue, and there's no value in racing it.
 */
function isBackfillCampaignActive(): boolean {
  try {
    if (!fs.existsSync(BACKFILL_QUEUE_PATH)) return false;
    const text = fs.readFileSync(BACKFILL_QUEUE_PATH, 'utf8');
    const queue = JSON.parse(text) as unknown;
    return Array.isArray(queue) && queue.length > 0;
  } catch (err) {
    logger.warn(`[scheduler] could not inspect backfill queue: ${(err as Error).message}`);
    return false;
  }
}

// ── Multi-task timer registry ────────────────────────────────────────────────
//
// Each scheduler_task row owns its own setTimeout chain. The chain re-arms in
// its own .finally() so even a misbehaving task can't kill its successors.
// Two tasks firing at the same minute are serialized by the shared `running`
// flag (only one ScrapingWorker.run can be active at a time, since both
// paths share the same Playwright browser session).

const taskTimers = new Map<number, ReturnType<typeof setTimeout>>();
let running = false;
let lastRun: { at: string; status: string; detail?: string; taskId?: number } | null = null;
let weeklyCatchupTimer: ReturnType<typeof setTimeout> | null = null;

const WEEKLY_CATCHUP_STARTUP_DELAY_MS = 2 * 60_000;
const WEEKLY_CATCHUP_RETRY_MS = 30 * 60_000;
const WEEKLY_CATCHUP_PROTECTED_RETRY_MS = 6 * 60 * 60_000;
const LAST_TOUCH_LAG_DAYS = 2;
const LAST_TOUCH_LOOKBACK_DAYS = 4;

// ── Date helpers ─────────────────────────────────────────────────────────────

/**
 * Last completed natural week (Mon-Sun) ending on or before today.
 * If today is Mon 5-11, returns 2026-05-04..2026-05-10.
 */
function lastCompletedWeekRange(now: Date = new Date()): { startDate: string; endDate: string } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dow = today.getDay(); // 0=Sun..6=Sat
  // daysSinceLastSunday: 0 if today is Sun, 1 if Mon, ... 6 if Sat
  const daysSinceLastSunday = dow === 0 ? 7 : dow;
  const lastSunday = addDays(today, -daysSinceLastSunday);
  const monday = addDays(lastSunday, -6);
  return { startDate: formatDate(monday), endDate: formatDate(lastSunday) };
}

/**
 * Last completed natural month ending on or before today.
 * If today is 2026-05-11, returns 2026-04-01..2026-04-30.
 */
function lastCompletedMonthRange(now: Date = new Date()): { startDate: string; endDate: string } {
  const y = now.getFullYear();
  const m = now.getMonth(); // 0..11
  // Last day of previous month: day 0 of current month
  const lastDayPrev = new Date(y, m, 0);
  const firstDayPrev = new Date(lastDayPrev.getFullYear(), lastDayPrev.getMonth(), 1);
  return { startDate: formatDate(firstDayPrev), endDate: formatDate(lastDayPrev) };
}

/**
 * Last completed natural day. A daily funnel task firing at 00:00 collects
 * yesterday, not a partial current-day row.
 */
function lastCompletedDayRange(now: Date = new Date()): { startDate: string; endDate: string } {
  // setTimeout can fire a few milliseconds before the wall-clock target. A
  // 00:00 daily task that runs at 23:59:59.999 must still collect yesterday
  // relative to the intended midnight, not two days ago.
  const effectiveNow = new Date(now.getTime() + 60_000);
  const today = new Date(effectiveNow.getFullYear(), effectiveNow.getMonth(), effectiveNow.getDate());
  const yesterday = addDays(today, -1);
  const day = formatDate(yesterday);
  return { startDate: day, endDate: day };
}

function delayedDailyRanges(lagDays: number, lookbackDays: number, now: Date = new Date()): Array<{ startDate: string; endDate: string }> {
  const effectiveNow = new Date(now.getTime() + 60_000);
  const today = new Date(effectiveNow.getFullYear(), effectiveNow.getMonth(), effectiveNow.getDate());
  const end = addDays(today, -lagDays);
  const start = addDays(end, -(lookbackDays - 1));
  const ranges: Array<{ startDate: string; endDate: string }> = [];
  for (let d = new Date(start); d <= end; d = addDays(d, 1)) {
    const day = formatDate(d);
    ranges.push({ startDate: day, endDate: day });
  }
  return ranges;
}

// ── Common guard before any collection ───────────────────────────────────────

/** Returns null if collection may proceed, or a skip reason if it must not. */
function preflightSkip(): { reason: string; status: string } | null {
  if (running) {
    return { reason: 'A collection run is already in progress', status: 'skipped' };
  }
  const workerStatus = getScrapingWorkerStatus();
  if (workerStatus.running) {
    return { reason: `ScrapingWorker already running since ${workerStatus.startedAt}`, status: 'skipped' };
  }
  const cd = getCooldownState();
  if (cd.active) {
    return { reason: `Cooldown active: ${Math.round(cd.remainingMs / 60_000)}m remaining`, status: 'skipped' };
  }
  if (isBackfillCampaignActive()) {
    return { reason: 'Backfill campaign active (data/backfill_queue.json non-empty)', status: 'skipped' };
  }
  return null;
}

// ── Weekly collection helpers ─────────────────────────────────────────────────

/**
 * Count how many products already have overview data in DB for a given
 * snapshot_date (= week's Sunday). Used to distinguish "no data on Meta yet"
 * from "data already written in a previous run".
 */
function countProductsWithOverviewForWeek(snapshotDate: string): number {
  const db = getDb();
  const row = db.prepare(
    'SELECT COUNT(DISTINCT product_id) AS cnt FROM panel_overview WHERE snapshot_date = ? AND period_days = 7'
  ).get(snapshotDate) as { cnt: number };
  return row?.cnt ?? 0;
}

function expectedWeeklyProductCount(): number {
  return ProductModel.findAll().length;
}

function latestWeeklyCoverage(now: Date = new Date()): {
  range: { startDate: string; endDate: string };
  actual: number;
  expected: number;
  complete: boolean;
} {
  const range = lastCompletedWeekRange(now);
  const expected = expectedWeeklyProductCount();
  const actual = countProductsWithOverviewForWeek(range.endDate);
  return { range, actual, expected, complete: expected > 0 && actual >= expected };
}

function weeklyCatchupEligibleAt(range: { endDate: string }): Date {
  const end = parseLocalDate(range.endDate);
  if (!end) return new Date(0);
  const monday = addDays(end, 1);
  monday.setHours(3, 0, 0, 0);
  return monday;
}

function weeklyCatchupRetryDelay(status?: string, detail?: string): number {
  const text = `${status ?? ''} ${detail ?? ''}`.toLowerCase();
  if (
    status === 'rate-limited' ||
    text.includes('cooldown') ||
    text.includes('protected recovery') ||
    text.includes('unable to load content') ||
    text.includes('prior-week fallback')
  ) {
    return WEEKLY_CATCHUP_PROTECTED_RETRY_MS;
  }
  return WEEKLY_CATCHUP_RETRY_MS;
}

function scheduleWeeklyCatchup(delayMs: number, reason: string): void {
  if (weeklyCatchupTimer) clearTimeout(weeklyCatchupTimer);
  logger.info(`[scheduler:weekly-catchup] Scheduled in ${Math.round(delayMs / 60_000)}m (${reason})`);
  weeklyCatchupTimer = setTimeout(() => {
    weeklyCatchupTimer = null;
    runWeeklyCatchup(reason).catch(err => {
      logger.error(`[scheduler:weekly-catchup] Unhandled error: ${err instanceof Error ? err.message : err}`);
      scheduleWeeklyCatchup(weeklyCatchupRetryDelay('error', err instanceof Error ? err.message : String(err)), 'unhandled error retry');
    });
  }, Math.max(1000, delayMs));
}

async function runWeeklyCatchup(reason: string): Promise<void> {
  const now = new Date();
  const coverage = latestWeeklyCoverage(now);
  const eligibleAt = weeklyCatchupEligibleAt(coverage.range);

  if (now < eligibleAt) {
    const delay = eligibleAt.getTime() - now.getTime();
    logger.info(
      `[scheduler:weekly-catchup] Latest week ${coverage.range.startDate}..${coverage.range.endDate} ` +
      `is not eligible until ${eligibleAt.toLocaleString()}`,
    );
    scheduleWeeklyCatchup(delay, 'waiting for weekly collection window');
    return;
  }

  if (coverage.complete) {
    logger.info(
      `[scheduler:weekly-catchup] Latest week complete ` +
      `(${coverage.actual}/${coverage.expected} products for ${coverage.range.endDate}); no catch-up needed`,
    );
    return;
  }

  const skip = preflightSkip();
  if (skip) {
    logger.warn(`[scheduler:weekly-catchup] Cannot run yet — ${skip.reason}`);
    scheduleWeeklyCatchup(weeklyCatchupRetryDelay(skip.status, skip.reason), skip.reason);
    return;
  }

  logger.warn(
    `[scheduler:weekly-catchup] Latest week incomplete ` +
    `(${coverage.actual}/${coverage.expected} products for ${coverage.range.endDate}); running catch-up (${reason})`,
  );
  const result = await runWeeklyCollection();
  const after = latestWeeklyCoverage();
  if (!after.complete) {
    logger.warn(
      `[scheduler:weekly-catchup] Still incomplete after catch-up ` +
      `(${after.actual}/${after.expected} products for ${after.range.endDate}, status=${result.status}); retrying later`,
    );
    scheduleWeeklyCatchup(
      weeklyCatchupRetryDelay(result.status, result.detail),
      `latest week still incomplete: ${result.status}`,
    );
  } else {
    logger.info(`[scheduler:weekly-catchup] Catch-up complete (${after.actual}/${after.expected} products)`);
  }
}

// ── Weekly collection (latest complete natural week, with prior-week fallback) ─

/**
 * Run a collection for the most recent complete natural week.
 * E.g. if today is Mon May 11, collects Mon May 4 – Sun May 10.
 *
 * Fallback behaviour: if Meta hasn't published data for the target week yet
 * (all products return 0 successful panels AND the week isn't already in the
 * DB), automatically retries with the prior week. The prior week's data is
 * almost certainly already in the DB, so the scraper will skip writing (UNIQUE
 * constraint) and we surface a "duplicate data" notice in the run detail. This
 * avoids surfacing a no-data result as an error — platform update lag is not a
 * crawler bug.
 */
export async function runWeeklyCollection(): Promise<{ status: string; detail?: string }> {
  const skip = preflightSkip();
  if (skip) {
    logger.warn(`[scheduler:weekly] Skipping run — ${skip.reason}`);
    lastRun = { at: new Date().toISOString(), status: skip.status, detail: skip.reason };
    return lastRun;
  }

  running = true;
  const startedAt = new Date().toISOString();
  const primaryRange = lastCompletedWeekRange();
  logger.info(`[scheduler:weekly] Incremental collection started for ${primaryRange.startDate}..${primaryRange.endDate}`);

  try {
    // 2026-05-09: dropped the in-call retry. Previous version retried up to
    // 3 times after a rate-limit hit, each retry re-engaging Meta's protection
    // and extending the cooldown by another 30 min — observed 03:27 → 03:58
    // → 04:28 cascade where the original 30-min limit became 90+ min because
    // we kept knocking. Better to record a failure now; the next scheduled
    // tick will run after Meta has fully calmed down.
    const results = await ScrapingWorker.run({});

    const summary = results.map(r => ({
      productId: r.productId,
      status: r.status,
      panelsOk: r.panels.filter(p => p.success).length,
      panelsTotal: r.panels.length,
    }));
    const totalOk = summary.reduce((s, r) => s + r.panelsOk, 0);
    const allOk = summary.every(s => s.status === 'success');
    const detail = summary.map(s => `${s.productId}: ${s.panelsOk}/${s.panelsTotal} panels`).join('; ');

    // ── Prior-week fallback ───────────────────────────────────────────────────
    // Trigger when: every product got 0 successful panels AND the target week
    // doesn't exist in DB yet. This pattern means Meta hasn't published the
    // week's analytics yet (platform update lag), not a crawler error.
    if (totalOk === 0 && countProductsWithOverviewForWeek(primaryRange.endDate) === 0) {
      const priorEnd = addDays(parseLocalDate(primaryRange.endDate)!, -7);
      const priorStart = addDays(parseLocalDate(primaryRange.startDate)!, -7);
      const fallbackRange = { startDate: formatDate(priorStart), endDate: formatDate(priorEnd) };

      const alreadyInDb = countProductsWithOverviewForWeek(fallbackRange.endDate);
      const duplicateNote = alreadyInDb > 0
        ? `prior-week data already in DB (${alreadyInDb} products) — no new rows will be written`
        : 'fetching prior-week data';

      logger.warn(
        `[scheduler:weekly] ${primaryRange.startDate}..${primaryRange.endDate} returned no data ` +
        `(platform update lag) — falling back to prior week ${fallbackRange.startDate}..${fallbackRange.endDate}. ` +
        duplicateNote,
      );

      const products = ProductModel.findAll();
      const fallbackResults = await ScrapingWorker.run({
        productIds: products.map(p => p.id),
        productDateRanges: products.map(p => ({
          productId: p.id,
          dateRanges: [fallbackRange],
        })),
      });

      const fbSummary = fallbackResults.map(r => ({
        productId: r.productId,
        panelsOk: r.panels.filter(p => p.success).length,
        panelsTotal: r.panels.length,
      }));
      const fbDetail =
        `[prior-week fallback ${fallbackRange.startDate}..${fallbackRange.endDate}: ${duplicateNote}] ` +
        fbSummary.map(s => `${s.productId}: ${s.panelsOk}/${s.panelsTotal} panels`).join('; ');

      lastRun = { at: startedAt, status: 'partial', detail: fbDetail };
      logger.info(`[scheduler:weekly] Fallback finished — ${fbDetail}`);
      return lastRun;
    }
    // ─────────────────────────────────────────────────────────────────────────

    lastRun = { at: startedAt, status: allOk ? 'success' : 'partial', detail };
    logger.info(`[scheduler:weekly] Collection finished: ${lastRun.status} — ${detail}`);
    return lastRun;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = err instanceof RateLimitError ? 'rate-limited' : 'error';
    lastRun = { at: startedAt, status, detail: message };
    logger.error(`[scheduler:weekly] Collection ${status}: ${message}`);
    return lastRun;
  } finally {
    running = false;
  }
}

// ── Monthly collection ───────────────────────────────────────────────────────

/**
 * Run a collection for the most recent complete natural month.
 * Uses DOM-only KPI path (period_days >= 28) — see feedback_monthly_no_csv.md.
 * Funnel attribution is restricted to event-surface per operator policy
 * (Meta backfills monthly last-touch later than event, and we only want
 * one row per month per product).
 */
export async function runMonthlyCollection(): Promise<{ status: string; detail?: string }> {
  const skip = preflightSkip();
  if (skip) {
    logger.warn(`[scheduler:monthly] Skipping run — ${skip.reason}`);
    lastRun = { at: new Date().toISOString(), status: skip.status, detail: skip.reason };
    return lastRun;
  }

  running = true;
  const startedAt = new Date().toISOString();
  const range = lastCompletedMonthRange();
  logger.info(`[scheduler:monthly] Monthly collection started for ${range.startDate}..${range.endDate}`);

  try {
    const products = ProductModel.findAll();
    const productDateRanges = products.map(p => ({
      productId: p.id,
      dateRanges: [{ startDate: range.startDate, endDate: range.endDate }],
    }));
    const results = await ScrapingWorker.run({
      productIds: products.map(p => p.id),
      productDateRanges,
      funnelAttributions: ['event surface'] as FunnelAttribution[],
    });

    const summary = results.map(r => ({
      productId: r.productId,
      status: r.status,
      panelsOk: r.panels.filter(p => p.success).length,
      panelsTotal: r.panels.length,
    }));
    const allOk = summary.every(s => s.status === 'success');
    const detail = summary.map(s => `${s.productId}: ${s.panelsOk}/${s.panelsTotal} panels`).join('; ');
    lastRun = { at: startedAt, status: allOk ? 'success' : 'partial', detail };
    logger.info(`[scheduler:monthly] Collection finished: ${lastRun.status} — ${detail}`);
    return lastRun;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = err instanceof RateLimitError ? 'rate-limited' : 'error';
    lastRun = { at: startedAt, status, detail: message };
    logger.error(`[scheduler:monthly] Collection ${status}: ${message}`);
    return lastRun;
  } finally {
    running = false;
  }
}

// ── Daily funnel collection ─────────────────────────────────────────────────

async function runDailyFunnelCollectionForAttribution(args: {
  attribution: FunnelAttribution;
  ranges: Array<{ startDate: string; endDate: string }>;
  logKey: string;
  forceRecollect?: boolean;
}): Promise<{ status: string; detail?: string }> {
  const skip = preflightSkip();
  if (skip) {
    logger.warn(`[scheduler:${args.logKey}] Skipping run — ${skip.reason}`);
    lastRun = { at: new Date().toISOString(), status: skip.status, detail: skip.reason };
    return lastRun;
  }

  running = true;
  const startedAt = new Date().toISOString();
  const rangeLabel = args.ranges.length === 1
    ? args.ranges[0].startDate
    : `${args.ranges[0].startDate}..${args.ranges[args.ranges.length - 1].endDate}`;
  logger.info(`[scheduler:${args.logKey}] Funnel collection started for ${rangeLabel} (${args.attribution})`);

  try {
    const products = ProductModel.findAll();
    const productDateRanges = products.map(p => ({
      productId: p.id,
      dateRanges: args.ranges,
    }));
    const results = await ScrapingWorker.run({
      productIds: products.map(p => p.id),
      panels: ['funnel'],
      productDateRanges,
      funnelAttributions: [args.attribution] as FunnelAttribution[],
      forceRecollect: args.forceRecollect,
    });

    const summary = results.map(r => ({
      productId: r.productId,
      status: r.status,
      panelsOk: r.panels.filter(p => p.success).length,
      panelsTotal: r.panels.length,
    }));
    const allOk = summary.every(s => s.status === 'success');
    const detail = `[${args.logKey} ${rangeLabel} ${args.attribution}] ` +
      summary.map(s => `${s.productId}: ${s.panelsOk}/${s.panelsTotal} panels`).join('; ');
    lastRun = { at: startedAt, status: allOk ? 'success' : 'partial', detail };
    logger.info(`[scheduler:${args.logKey}] Collection finished: ${lastRun.status} — ${detail}`);
    return lastRun;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = err instanceof RateLimitError ? 'rate-limited' : 'error';
    lastRun = { at: startedAt, status, detail: message };
    logger.error(`[scheduler:${args.logKey}] Collection ${status}: ${message}`);
    return lastRun;
  } finally {
    running = false;
  }
}

/**
 * Run a lightweight funnel-only collection for yesterday. This gives the
 * fastest-changing acquisition data a daily refresh while the slower panels
 * remain on the weekly task.
 */
export async function runDailyFunnelCollection(): Promise<{ status: string; detail?: string }> {
  return runDailyFunnelCollectionForAttribution({
    attribution: 'event surface',
    ranges: [lastCompletedDayRange()],
    logKey: 'daily-funnel',
  });
}

/**
 * Backfill last-touch after Meta attribution has had time to settle. This
 * intentionally force-recollects a rolling window so earlier all-zero
 * last-touch rows are overwritten when Meta later publishes the attribution.
 */
export async function runDailyFunnelLastTouchCollection(): Promise<{ status: string; detail?: string }> {
  return runDailyFunnelCollectionForAttribution({
    attribution: 'last-touch surface',
    ranges: delayedDailyRanges(LAST_TOUCH_LAG_DAYS, LAST_TOUCH_LOOKBACK_DAYS),
    logKey: 'daily-funnel-last-touch',
    forceRecollect: true,
  });
}

// ── Next-fire computation per task ───────────────────────────────────────────

/**
 * Compute the next firing Date for a task based on its cadence.
 * - daily: today at hh:mm, or tomorrow if already past.
 * - weekly: next occurrence of day_of_week at hh:mm.
 * - monthly: next occurrence of day_of_month at hh:mm (clipped to month length).
 */
export function computeNextRunForTask(task: SchedulerTask, now: Date = new Date()): Date {
  const next = new Date(now);
  next.setSeconds(0, 0);
  next.setHours(task.hour, task.minute, 0, 0);

  if (task.cadence === 'daily') {
    if (next <= now) next.setDate(next.getDate() + 1);
    return next;
  }

  if (task.cadence === 'weekly') {
    const target = task.day_of_week ?? 1;
    const cur = now.getDay();
    let ahead = target - cur;
    if (ahead < 0 || (ahead === 0 && next <= now)) ahead += 7;
    next.setDate(now.getDate() + ahead);
    return next;
  }

  // monthly: clip day_of_month to month length so day=31 on Feb resolves to last day
  const targetDom = task.day_of_month ?? 1;
  let candidate = new Date(now.getFullYear(), now.getMonth(), 1, task.hour, task.minute, 0, 0);
  const daysInThisMonth = new Date(candidate.getFullYear(), candidate.getMonth() + 1, 0).getDate();
  const domThisMonth = Math.min(targetDom, daysInThisMonth);
  candidate.setDate(domThisMonth);
  if (candidate <= now) {
    candidate = new Date(now.getFullYear(), now.getMonth() + 1, 1, task.hour, task.minute, 0, 0);
    const daysNext = new Date(candidate.getFullYear(), candidate.getMonth() + 1, 0).getDate();
    candidate.setDate(Math.min(targetDom, daysNext));
  }
  return candidate;
}

// ── Per-task timer arm ───────────────────────────────────────────────────────

const FAILSAFE_RESCHEDULE_MS = 60 * 60_000;

function describeTask(task: SchedulerTask): string {
  const dow = (n: number) => ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][n] ?? `?${n}`;
  const hhmm = `${String(task.hour).padStart(2,'0')}:${String(task.minute).padStart(2,'0')}`;
  if (task.cadence === 'daily') return `${task.granularity}·daily@${hhmm}`;
  if (task.cadence === 'weekly') return `${task.granularity}·weekly[${dow(task.day_of_week ?? 1)}]@${hhmm}`;
  return `${task.granularity}·monthly[day ${task.day_of_month ?? 1}]@${hhmm}`;
}

function armTask(task: SchedulerTask): void {
  const existing = taskTimers.get(task.id);
  if (existing) clearTimeout(existing);

  if (!task.enabled) {
    logger.info(`[scheduler] Task #${task.id} ${describeTask(task)} disabled — not armed`);
    return;
  }

  const nextRun = computeNextRunForTask(task);
  const ms = Math.max(1000, nextRun.getTime() - Date.now());
  logger.info(`[scheduler] Task #${task.id} ${describeTask(task)} next at ${nextRun.toLocaleString()} (in ${Math.round(ms / 3600000)}h)`);

  const handle = setTimeout(() => {
    fireTask(task.id).finally(() => {
      // Always re-arm from the DB row (in case the task was edited mid-flight).
      const latest = SchedulerTaskModel.findById(task.id);
      if (latest) armTask(latest);
      else logger.info(`[scheduler] Task #${task.id} no longer exists; not re-arming`);
    });
  }, ms);
  taskTimers.set(task.id, handle);
}

async function fireTask(taskId: number): Promise<void> {
  const task = SchedulerTaskModel.findById(taskId);
  if (!task) return;
  if (!task.enabled) return;

  logger.info(`[scheduler] Firing task #${task.id} ${describeTask(task)}`);
  const fn = task.granularity === 'monthly'
    ? runMonthlyCollection
    : task.granularity === 'daily_funnel_last_touch'
      ? runDailyFunnelLastTouchCollection
      : task.granularity === 'daily_funnel'
      ? runDailyFunnelCollection
      : runWeeklyCollection;
  try {
    const result = await fn();
    SchedulerTaskModel.recordRun(task.id, result.status, result.detail);
    lastRun = { at: new Date().toISOString(), status: result.status, detail: result.detail, taskId: task.id };
    if (task.granularity === 'weekly' && result.status !== 'success') {
      scheduleWeeklyCatchup(
        weeklyCatchupRetryDelay(result.status, result.detail),
        `task #${task.id} finished ${result.status}`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`[scheduler] Task #${task.id} unhandled error: ${message}`);
    SchedulerTaskModel.recordRun(task.id, 'error', message);
    if (task.granularity === 'weekly') {
      scheduleWeeklyCatchup(weeklyCatchupRetryDelay('error', message), `task #${task.id} unhandled error`);
    }
  }
}

// ── Legacy bootstrap: migrate single-row config into one task on first boot ──

function migrateLegacyConfigIfNeeded(): void {
  if (SchedulerTaskModel.count() > 0) return;
  const legacy = SchedulerConfigModel.get();
  if (!legacy) {
    logger.info('[scheduler] No legacy config found; starting with empty task list');
    return;
  }
  const task = SchedulerTaskModel.create({
    granularity: 'weekly',
    cadence: legacy.mode === 'daily' ? 'daily' : 'weekly',
    day_of_week: legacy.mode === 'weekly' ? legacy.day_of_week : null,
    day_of_month: null,
    hour: legacy.hour,
    minute: legacy.minute,
    enabled: legacy.enabled ? 1 : 0,
    label: 'Migrated from legacy scheduler_config',
  });
  logger.info(`[scheduler] Migrated legacy config → task #${task.id} ${describeTask(task)}`);
}

function ensureDefaultWeeklyTaskEnabled(): void {
  const db = getDb();
  db.prepare(`
    UPDATE scheduler_config
    SET enabled=1,
        mode='weekly',
        day_of_week=1,
        hour=3,
        minute=0,
        updated_at=datetime('now')
    WHERE id=1
  `).run();

  const existing = db.prepare(`
    SELECT id FROM scheduler_tasks
    WHERE granularity='weekly'
      AND cadence='weekly'
      AND day_of_week=1
    ORDER BY id ASC
    LIMIT 1
  `).get() as { id: number } | undefined;

  if (existing) {
    db.prepare(`
      UPDATE scheduler_tasks
      SET enabled=1,
          hour=3,
          minute=0,
          updated_at=datetime('now')
      WHERE id=?
    `).run(existing.id);
    logger.info(`[scheduler] Default weekly task #${existing.id} enforced enabled`);
    return;
  }

  const task = SchedulerTaskModel.create({
    granularity: 'weekly',
    cadence: 'weekly',
    day_of_week: 1,
    hour: 3,
    minute: 0,
    enabled: 1,
    label: 'Weekly product data collection',
  });
  logger.info(`[scheduler] Default weekly task #${task.id} created and enabled`);
}

function ensureDefaultDailyFunnelTaskEnabled(): void {
  const db = getDb();
  const existing = db.prepare(`
    SELECT id FROM scheduler_tasks
    WHERE granularity='daily_funnel'
      AND cadence='daily'
    ORDER BY id ASC
    LIMIT 1
  `).get() as { id: number } | undefined;

  if (existing) {
    db.prepare(`
      UPDATE scheduler_tasks
      SET enabled=1,
          hour=0,
          minute=0,
          updated_at=datetime('now')
      WHERE id=?
    `).run(existing.id);
    logger.info(`[scheduler] Default daily funnel task #${existing.id} enforced enabled`);
    return;
  }

  const task = SchedulerTaskModel.create({
    granularity: 'daily_funnel',
    cadence: 'daily',
    day_of_week: null,
    day_of_month: null,
    hour: 0,
    minute: 0,
    enabled: 1,
    label: 'Daily funnel collection for yesterday',
  });
  logger.info(`[scheduler] Default daily funnel task #${task.id} created and enabled`);
}

function ensureDefaultDailyFunnelLastTouchTaskEnabled(): void {
  const db = getDb();
  const existing = db.prepare(`
    SELECT id FROM scheduler_tasks
    WHERE granularity='daily_funnel_last_touch'
      AND cadence='daily'
    ORDER BY id ASC
    LIMIT 1
  `).get() as { id: number } | undefined;

  if (existing) {
    db.prepare(`
      UPDATE scheduler_tasks
      SET enabled=1,
          hour=6,
          minute=0,
          updated_at=datetime('now')
      WHERE id=?
    `).run(existing.id);
    logger.info(`[scheduler] Default daily funnel last-touch task #${existing.id} enforced enabled`);
    return;
  }

  const task = SchedulerTaskModel.create({
    granularity: 'daily_funnel_last_touch',
    cadence: 'daily',
    day_of_week: null,
    day_of_month: null,
    hour: 6,
    minute: 0,
    enabled: 1,
    label: 'Daily funnel last-touch delayed backfill',
  });
  logger.info(`[scheduler] Default daily funnel last-touch task #${task.id} created and enabled`);
}

// ── Public API ───────────────────────────────────────────────────────────────

/** Start the scheduler. Reads tasks from DB and arms one timer per enabled task. */
export function startWeeklyScheduler(): void {
  try {
    migrateLegacyConfigIfNeeded();
    ensureDefaultWeeklyTaskEnabled();
    ensureDefaultDailyFunnelTaskEnabled();
    ensureDefaultDailyFunnelLastTouchTaskEnabled();
  } catch (err) {
    logger.error(`[scheduler] Legacy migration failed: ${err instanceof Error ? err.message : err}`);
  }
  startAllTasks();
  scheduleWeeklyCatchup(WEEKLY_CATCHUP_STARTUP_DELAY_MS, 'scheduler startup');
}

/** Arm every enabled task in the DB (idempotent — clears existing timers first). */
export function startAllTasks(): void {
  // Clear all existing timers
  for (const [, t] of taskTimers) clearTimeout(t);
  taskTimers.clear();

  let tasks: SchedulerTask[];
  try {
    tasks = SchedulerTaskModel.list();
  } catch (err) {
    logger.error(`[scheduler] Failed to read tasks; retrying in 1h: ${err instanceof Error ? err.message : err}`);
    setTimeout(startAllTasks, FAILSAFE_RESCHEDULE_MS);
    return;
  }

  const enabled = tasks.filter(t => t.enabled);
  logger.info(`[scheduler] Loaded ${tasks.length} task(s), ${enabled.length} enabled`);
  for (const t of enabled) armTask(t);
}

/** Reload after a task is added/edited/deleted. */
export function reloadScheduler(): void {
  startAllTasks();
}

/** Re-arm a single task (cheaper than reloading all when only one changed). */
export function reloadTask(taskId: number): void {
  const task = SchedulerTaskModel.findById(taskId);
  if (!task) {
    const t = taskTimers.get(taskId);
    if (t) { clearTimeout(t); taskTimers.delete(taskId); }
    return;
  }
  armTask(task);
}

/** Stop the scheduler (for graceful shutdown / tests). */
export function stopWeeklyScheduler(): void {
  for (const [, t] of taskTimers) clearTimeout(t);
  taskTimers.clear();
  if (weeklyCatchupTimer) {
    clearTimeout(weeklyCatchupTimer);
    weeklyCatchupTimer = null;
  }
  logger.info('[scheduler] All task timers cleared');
}

/** Status view for /api/scrape/scheduler. */
export function getSchedulerStatus() {
  const tasks = SchedulerTaskModel.list();
  const config = SchedulerConfigModel.get(); // kept for backward-compat shape
  const taskViews = tasks.map(t => ({
    id: t.id,
    granularity: t.granularity,
    cadence: t.cadence,
    day_of_week: t.day_of_week,
    day_of_month: t.day_of_month,
    hour: t.hour,
    minute: t.minute,
    enabled: t.enabled,
    label: t.label,
    description: describeTask(t),
    nextRun: t.enabled ? computeNextRunForTask(t).toISOString() : null,
    last_run_at: t.last_run_at,
    last_run_status: t.last_run_status,
    last_run_detail: t.last_run_detail,
  }));
  return {
    running,
    worker: getScrapingWorkerStatus(),
    lastRun,
    tasks: taskViews,
    // Legacy fields preserved so the old Schedule panel still renders until
    // Step 3 (frontend rewrite) lands.
    config,
    nextRun: taskViews.find(t => t.enabled)?.nextRun ?? null,
  };
}
