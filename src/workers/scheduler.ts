import { logger } from '@config/logger';
import { ScrapingWorker } from './scrapingWorker';
import { SchedulerConfigModel, type SchedulerConfig } from '@models/schedulerConfigModel';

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

  running = true;
  const startedAt = new Date().toISOString();
  logger.info('[scheduler] Incremental collection started (latest complete week)');

  try {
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
    lastRun = { at: startedAt, status: 'error', detail: message };
    logger.error(`[scheduler] Collection failed: ${message}`);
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

/** Schedule the next run and set the timer */
function scheduleNext(): void {
  // Clear any existing timer
  if (timer) { clearTimeout(timer); timer = null; }

  const config = SchedulerConfigModel.get();
  if (!config.enabled) {
    logger.info('[scheduler] Disabled — no automatic collection scheduled');
    return;
  }

  const nextRun = computeNextRun(config);
  const ms = nextRun.getTime() - Date.now();
  const label = config.mode === 'daily' ? 'daily' : `weekly (${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][config.day_of_week]})`;

  logger.info(`[scheduler] Next ${label} collection at ${nextRun.toLocaleString()} (in ${Math.round(ms / 3600000)}h)`);

  timer = setTimeout(async () => {
    await runWeeklyCollection();
    scheduleNext(); // Reschedule after completion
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
