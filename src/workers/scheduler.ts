import * as fs from 'fs';
import * as path from 'path';
import { logger } from '@config/logger';
import { ScrapingWorker, getScrapingWorkerStatus } from './scrapingWorker';
import { SchedulerConfigModel, type SchedulerConfig } from '@models/schedulerConfigModel';
import { RateLimitError } from '@scraper/rateLimit';
import { getCooldownState } from '@scraper/pacing';

const BACKFILL_QUEUE_PATH = process.env.BACKFILL_QUEUE_PATH
  ?? path.resolve(process.cwd(), 'data/backfill_queue.json');

/**
 * Backfill ticks fight the scheduler for the same products and the same Meta
 * session. While a backfill campaign is in flight (queue non-empty) we
 * suppress the scheduled weekly run — the backfill will catch the latest week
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

/** Timer handle for the next scheduled run */
let timer: ReturnType<typeof setTimeout> | null = null;

/** Whether a collection run is currently in progress */
let running = false;

/** Last run result */
let lastRun: { at: string; status: string; detail?: string } | null = null;

/**
 * Run a collection for the most recent complete natural week.
 * E.g. if today is Wed Apr 23, collects Mon Apr 14 – Sun Apr 20.
 */
export async function runWeeklyCollection(): Promise<{ status: string; detail?: string }> {
  if (running) {
    return { status: 'skipped', detail: 'A collection run is already in progress' };
  }

  const workerStatus = getScrapingWorkerStatus();
  if (workerStatus.running) {
    return { status: 'skipped', detail: `ScrapingWorker already running since ${workerStatus.startedAt}` };
  }

  // Respect the global cooldown — if the worker recently hit Meta's rate limit,
  // the platform expects us to be silent, not to fire another scheduled run.
  const cd = getCooldownState();
  if (cd.active) {
    const detail = `Cooldown active: ${Math.round(cd.remainingMs / 60_000)}m remaining`;
    logger.warn(`[scheduler] Skipping run — ${detail}`);
    lastRun = { at: new Date().toISOString(), status: 'skipped', detail };
    return lastRun;
  }

  if (isBackfillCampaignActive()) {
    const detail = 'Backfill campaign active (data/backfill_queue.json non-empty)';
    logger.info(`[scheduler] Skipping run — ${detail}`);
    lastRun = { at: new Date().toISOString(), status: 'skipped', detail };
    return lastRun;
  }

  running = true;
  const startedAt = new Date().toISOString();
  logger.info('[scheduler] Incremental collection started (latest complete week)');

  try {
    // 2026-05-09: dropped the in-call retry. Previous version retried up to
    // 3 times after a rate-limit hit, each retry re-engaging Meta's protection
    // and extending the cooldown by another 30 min — observed 03:27 → 03:58
    // → 04:28 cascade where the original 30-min limit became 90+ min because
    // we kept knocking. Better to record a failure now; the next scheduled
    // tick (24h later) will run after Meta has fully calmed down. The early
    // cooldown gate above also prevents this code from even entering during
    // an active cooldown.
    const results = await ScrapingWorker.run({});

    const summary = results.map(r => ({
      productId: r.productId,
      status: r.status,
      panelsOk: r.panels.filter(p => p.success).length,
      panelsTotal: r.panels.length,
    }));

    const allOk = summary.every(s => s.status === 'success');
    const detail = summary.map(s =>
      `${s.productId}: ${s.panelsOk}/${s.panelsTotal} panels`,
    ).join('; ');

    lastRun = { at: startedAt, status: allOk ? 'success' : 'partial', detail };
    logger.info(`[scheduler] Collection finished: ${lastRun.status} — ${detail}`);
    return lastRun;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = err instanceof RateLimitError ? 'rate-limited' : 'error';
    lastRun = { at: startedAt, status, detail: message };
    logger.error(`[scheduler] Collection ${status}: ${message}`);
    return lastRun;
  } finally {
    running = false;
  }
}

/** Get scheduler status for the API */
export function getSchedulerStatus() {
  const config = SchedulerConfigModel.get();
  return {
    running,
    worker: getScrapingWorkerStatus(),
    lastRun,
    config,
    nextRun: config.enabled ? computeNextRun(config).toISOString() : null,
  };
}

/** Compute the next run time based on config */
function computeNextRun(config: SchedulerConfig): Date {
  const now = new Date();
  const next = new Date(now);
  next.setHours(config.hour, config.minute, 0, 0);

  if (config.mode === 'daily') {
    // If today's scheduled time has passed, schedule for tomorrow
    if (next <= now) next.setDate(next.getDate() + 1);
  } else {
    // Weekly: find the next occurrence of the configured day
    const currentDay = now.getDay();
    let daysAhead = config.day_of_week - currentDay;
    if (daysAhead < 0 || (daysAhead === 0 && next <= now)) {
      daysAhead += 7;
    }
    next.setDate(now.getDate() + daysAhead);
  }

  return next;
}

/** Minimum delay before re-arming the timer if scheduling itself failed. */
const FAILSAFE_RESCHEDULE_MS = 60 * 60_000;

/** Schedule the next run and set the timer */
function scheduleNext(): void {
  // Clear any existing timer
  if (timer) { clearTimeout(timer); timer = null; }

  let config: SchedulerConfig;
  try {
    config = SchedulerConfigModel.get();
  } catch (err) {
    logger.error(`[scheduler] Failed to read config; retrying in 1h: ${err instanceof Error ? err.message : err}`);
    timer = setTimeout(scheduleNext, FAILSAFE_RESCHEDULE_MS);
    return;
  }

  if (!config.enabled) {
    logger.info('[scheduler] Disabled — no automatic collection scheduled');
    return;
  }

  const nextRun = computeNextRun(config);
  const ms = Math.max(1000, nextRun.getTime() - Date.now());
  const label = config.mode === 'daily' ? 'daily' : `weekly (${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][config.day_of_week]})`;

  logger.info(`[scheduler] Next ${label} collection at ${nextRun.toLocaleString()} (in ${Math.round(ms / 3600000)}h)`);

  timer = setTimeout(() => {
    // Always reschedule — even if the run or scheduler itself blows up — so the
    // setTimeout chain can never silently die after a single bad tick.
    runWeeklyCollection()
      .catch(err => logger.error(`[scheduler] Unhandled run error: ${err instanceof Error ? err.message : err}`))
      .finally(() => {
        try {
          scheduleNext();
        } catch (err) {
          logger.error(`[scheduler] scheduleNext failed; failsafe re-arm in 1h: ${err instanceof Error ? err.message : err}`);
          timer = setTimeout(scheduleNext, FAILSAFE_RESCHEDULE_MS);
        }
      });
  }, ms);
}

/**
 * Start the scheduler. Reads config from DB and sets up the timer.
 * Call this on server startup and whenever config changes.
 */
export function startWeeklyScheduler(): void {
  scheduleNext();
}

/** Reload the scheduler after config changes */
export function reloadScheduler(): void {
  scheduleNext();
}

/** Stop the scheduler (for graceful shutdown) */
export function stopWeeklyScheduler(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
    logger.info('[scheduler] Scheduler stopped');
  }
}
