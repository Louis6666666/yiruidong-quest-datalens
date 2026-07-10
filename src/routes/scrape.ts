import { Router, Request, Response } from 'express';
import { ScrapingWorker, getScrapingWorkerStatus } from '@workers/scrapingWorker';
import { CollectionRunModel } from '@models/collectionRunModel';
import { ProductModel } from '@models/productModel';
import { logger } from '@config/logger';
import { runWeeklyCollection, runMonthlyCollection, runDailyFunnelCollection, runDailyFunnelLastTouchCollection, getSchedulerStatus, reloadScheduler, reloadTask } from '@workers/scheduler';
import { SchedulerConfigModel } from '@models/schedulerConfigModel';
import { SchedulerTaskModel, type Granularity, type Cadence } from '@models/schedulerTaskModel';
import { disallowedPanels } from '@workers/productPanelMatrix';
import type { PanelName } from '../types/panels';
import type { FunnelAttribution } from '@scraper/analyticsCsvClient';
import type { ProductDateRange } from '../scripts/backfillPlanner';
import { addDays, formatDate, parseLocalDate } from '@scraper/analyticsCsvClient';
import { RateLimitError } from '@scraper/rateLimit';
import { getCooldownState, jitter } from '@scraper/pacing';
import { requireAuth, requireRole } from '../middleware/auth';
import { planMissingMonthlyBaselines, runMonthlyAdditiveAudit } from '@services/monthlyAdditiveAudit';

const router = Router();
// All scrape routes require an authenticated user. Read-only views
// (GET /runs, GET /scheduler) only require viewer; mutating routes require
// operator. Wired per-route below rather than via router.use(...) so the
// role tier is visible at the call site.

/**
 * POST /api/scrape/run
 * Trigger a scraping run for one or more products.
 *
 * Body (optional):
 *   { productIds?: string[], panels?: PanelName[] }
 *
 * If productIds omitted, scrapes all products.
 * If panels omitted, scrapes all registered panels.
 */
router.post('/run', requireAuth, requireRole('operator'), async (req: Request, res: Response) => {
  try {
    const { productIds, panels, dateRange, productDateRanges, funnelAttributions, forceRecollect } = req.body as {
      productIds?: string[];
      panels?: PanelName[];
      dateRange?: { startDate?: string; endDate?: string };
      productDateRanges?: { productId: string; dateRanges: ProductDateRange[] }[];
      funnelAttributions?: FunnelAttribution[];
      forceRecollect?: boolean;
    };

    logger.info('Scrape run triggered', { productIds, panels, dateRange, productDateRanges, funnelAttributions, forceRecollect });

    const workerStatus = getScrapingWorkerStatus();
    if (workerStatus.running) {
      res.status(409).json({
        ok: false,
        error: `ScrapingWorker already running since ${workerStatus.startedAt}`,
        worker: workerStatus,
      });
      return;
    }

    const cd = getCooldownState();
    if (cd.active) {
      res.status(429).json({
        ok: false,
        error: `Cooldown active: ${Math.round(cd.remainingMs / 60_000)}m remaining`,
        cooldown: cd,
      });
      return;
    }

    // Validate panel × product_type combinations when caller pinned both.
    if (panels?.length && productIds?.length) {
      for (const pid of productIds) {
        const product = ProductModel.findById(pid);
        if (!product) {
          res.status(404).json({ ok: false, error: `Product not found: ${pid}` });
          return;
        }
        const bad = disallowedPanels(product.product_type, panels);
        if (bad.length === panels.length) {
          res.status(400).json({
            ok: false,
            error: `Product ${pid} (${product.product_type}) does not support any of the requested panels: ${bad.join(', ')}`,
          });
          return;
        }
      }
    }

    const results = await ScrapingWorker.run({
      productIds,
      panels,
      dateRange,
      productDateRanges,
      funnelAttributions,
      forceRecollect,
    });

    const summary = results.map(r => ({
      productId: r.productId,
      runId: r.runId,
      status: r.status,
      panelsOk: r.panels.filter(p => p.success).length,
      panelsTotal: r.panels.length,
      duration_ms: r.totalDuration_ms,
    }));

    res.json({ ok: true, data: summary, total: results.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Scrape run error', { message });
    if (err instanceof RateLimitError) {
      res.status(429).json({ ok: false, error: message, cooldown: getCooldownState() });
      return;
    }
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/scrape/runs
 * Get recent collection run history.
 * Query: ?productId=xxx&limit=20
 */
router.get('/runs', requireAuth, (req: Request, res: Response) => {
  try {
    const { productId, limit } = req.query;
    const limitNum = Math.min(Math.max(parseInt(limit as string, 10) || 20, 1), 100);

    let runs;
    if (productId) {
      runs = CollectionRunModel.findByProduct(productId as string, limitNum);
    } else {
      // Get latest runs across all products
      const products = ProductModel.findAll();
      runs = products.flatMap((p: any) =>
        CollectionRunModel.findByProduct(p.id, 5),
      ).sort((a: any, b: any) =>
        b.started_at.localeCompare(a.started_at),
      ).slice(0, limitNum);
    }

    res.json({ ok: true, data: runs, total: runs.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Get runs error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * POST /api/scrape/monthly-audit
 * Read-only additive metric audit. Uses existing monthly snapshots as the
 * baseline and recomputes the same month from weekly daily time series.
 * Non-additive metrics (reach, active users, rates, ARPU/ARPPU, retention)
 * are deliberately excluded.
 */
router.post('/monthly-audit', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  try {
    const cutoffDays = req.body?.cutoffDays == null ? 28 : Number(req.body.cutoffDays);
    const maxIssues = req.body?.maxIssues == null ? 500 : Number(req.body.maxIssues);
    const result = runMonthlyAdditiveAudit({ cutoffDays, maxIssues });
    res.json({ ok: true, data: result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Monthly additive audit error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * POST /api/scrape/monthly-audit/fetch-missing
 * Scrape a small batch of missing monthly baseline snapshots from Meta.
 * This is intentionally batched because each unit is a real browser scrape.
 */
router.post('/monthly-audit/fetch-missing', requireAuth, requireRole('operator'), async (req: Request, res: Response) => {
  try {
    const workerStatus = getScrapingWorkerStatus();
    if (workerStatus.running) {
      res.status(409).json({ ok: false, error: `ScrapingWorker already running since ${workerStatus.startedAt}`, worker: workerStatus });
      return;
    }
    const cd = getCooldownState();
    if (cd.active) {
      res.status(429).json({ ok: false, error: `Cooldown active: ${Math.round(cd.remainingMs / 60_000)}m remaining`, cooldown: cd });
      return;
    }

    const cutoffDays = req.body?.cutoffDays == null ? 28 : Number(req.body.cutoffDays);
    const maxUnits = req.body?.maxUnits == null ? 12 : Number(req.body.maxUnits);
    const units = planMissingMonthlyBaselines({ cutoffDays, maxUnits });
    if (!units.length) {
      res.json({ ok: true, message: 'No missing monthly baselines to fetch', data: { units: [], batches: [] } });
      return;
    }

    const batches: Array<{ panel: PanelName; attribution?: FunnelAttribution; count: number; result: any }> = [];
    const groupKey = (u: typeof units[number]) => `${u.panel}|${u.attribution ?? ''}`;
    const groups = new Map<string, typeof units>();
    for (const unit of units) {
      const key = groupKey(unit);
      groups.set(key, [...(groups.get(key) ?? []), unit]);
    }

    for (const [key, group] of groups) {
      const [panel, attribution] = key.split('|') as [PanelName, FunnelAttribution | ''];
      const byProduct = new Map<string, ProductDateRange[]>();
      for (const unit of group) {
        byProduct.set(unit.productId, [
          ...(byProduct.get(unit.productId) ?? []),
          { startDate: unit.startDate, endDate: unit.endDate },
        ]);
      }
      const result = await ScrapingWorker.run({
        panels: [panel],
        productDateRanges: [...byProduct.entries()].map(([productId, dateRanges]) => ({ productId, dateRanges })),
        funnelAttributions: attribution ? [attribution as FunnelAttribution] : undefined,
        forceRecollect: true,
      });
      batches.push({ panel, attribution: attribution || undefined, count: group.length, result });
    }

    res.json({ ok: true, data: { units, batches } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Monthly audit fetch-missing error', { message });
    if (err instanceof RateLimitError) {
      res.status(429).json({ ok: false, error: message, cooldown: getCooldownState() });
      return;
    }
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * POST /api/scrape/backfill
 * Backfill historical data by splitting a date range into natural weeks (Mon–Sun).
 *
 * Body:
 *   {
 *     weeks?: number,                          // Number of past weeks to backfill (default 13 = ~3 months)
 *     startDate?: string,                      // Or specify explicit range (YYYY-MM-DD)
 *     endDate?: string,
 *     panels?: PanelName[],
 *     productIds?: string[],
 *     funnelAttributions?: FunnelAttribution[],
 *     delayBetweenWeeksMs?: number             // Delay between weekly runs to avoid rate limiting (default 10000)
 *   }
 *
 * The range is split into Mon–Sun natural weeks. Partial weeks at boundaries are trimmed.
 */
router.post('/backfill', requireAuth, requireRole('operator'), async (req: Request, res: Response) => {
  try {
    const {
      weeks,
      startDate: startStr,
      endDate: endStr,
      panels,
      productIds,
      funnelAttributions,
      forceRecollect,
      // Default 5–10 minutes (jittered) — a real human picking a different week
      // takes a moment to think, scroll, click. The previous 10s default is what
      // got the account rate-limited on 2026-04-27. Pass an explicit value to
      // override (e.g. 0 to remove pacing for a one-off rebuild).
      delayBetweenWeeksMs = jitter(300_000, 600_000),
    } = req.body as {
      weeks?: number;
      startDate?: string;
      endDate?: string;
      panels?: PanelName[];
      productIds?: string[];
      funnelAttributions?: FunnelAttribution[];
      forceRecollect?: boolean;
      delayBetweenWeeksMs?: number;
    };

    // Determine the overall date range
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const daysSinceMonday = (today.getDay() + 6) % 7;
    const thisWeekMonday = addDays(today, -daysSinceMonday);

    let rangeStart: Date;
    let rangeEnd: Date;

    if (startStr && endStr) {
      const s = parseLocalDate(startStr);
      const e = parseLocalDate(endStr);
      if (!s || !e || e < s) {
        res.status(400).json({ ok: false, error: `Invalid date range: ${startStr} to ${endStr}` });
        return;
      }
      rangeStart = s;
      rangeEnd = e;
    } else {
      const numWeeks = Math.max(1, Math.min(weeks ?? 13, 52));
      rangeEnd = addDays(thisWeekMonday, -1); // Last Sunday
      rangeStart = addDays(thisWeekMonday, -numWeeks * 7); // numWeeks Mondays ago
    }

    // Align rangeStart to Monday (round up)
    const startDow = (rangeStart.getDay() + 6) % 7; // 0=Mon
    if (startDow !== 0) {
      rangeStart = addDays(rangeStart, 7 - startDow);
    }
    // Align rangeEnd to Sunday (round down)
    const endDow = (rangeEnd.getDay() + 6) % 7; // 6=Sun
    if (endDow !== 6) {
      rangeEnd = addDays(rangeEnd, -(endDow + 1));
    }

    // Don't include the current (incomplete) week
    if (rangeEnd >= thisWeekMonday) {
      rangeEnd = addDays(thisWeekMonday, -1);
    }

    if (rangeEnd < rangeStart) {
      res.status(400).json({ ok: false, error: 'No complete natural weeks in the specified range' });
      return;
    }

    // Build list of weekly intervals [monday, sunday]
    const weekIntervals: Array<{ startDate: string; endDate: string; label: string }> = [];
    let cursor = new Date(rangeStart);
    while (cursor <= rangeEnd) {
      const monday = new Date(cursor);
      const sunday = addDays(monday, 6);
      if (sunday > rangeEnd) break;
      weekIntervals.push({
        startDate: formatDate(monday),
        endDate: formatDate(sunday),
        label: `${formatDate(monday)} ~ ${formatDate(sunday)}`,
      });
      cursor = addDays(monday, 7);
    }

    logger.info(`Backfill started: ${weekIntervals.length} weeks from ${formatDate(rangeStart)} to ${formatDate(rangeEnd)}`);

    // Pre-validate auth once before starting the loop
    const { AuthService } = await import('@services/authService');
    const authStatus = await AuthService.getStatus();
    if (!authStatus.loggedIn) {
      res.status(401).json({ ok: false, error: 'Not logged in. Please login first via /api/auth/login or manual-login script.' });
      return;
    }
    logger.info('Backfill: auth pre-check passed, starting weekly collection');

    // Run scraper for each week sequentially
    const allResults: Array<{
      week: string;
      results: Awaited<ReturnType<typeof ScrapingWorker.run>>;
    }> = [];

    let abortedAt: { week: string; error: string } | null = null;
    // Long backfills (hours) outlive Meta's session lifetime. Re-validate every
    // ~30 minutes so cookie expiry surfaces as a clean abort, not 50 silent
    // failures. The ScrapingWorker still uses skipAuthCheck=true to avoid
    // re-validating per-week (which itself launches a browser).
    let lastAuthCheckAt = Date.now();
    const AUTH_REVALIDATE_INTERVAL_MS = 30 * 60_000;

    for (let i = 0; i < weekIntervals.length; i++) {
      const week = weekIntervals[i];
      logger.info(`Backfill week ${i + 1}/${weekIntervals.length}: ${week.label}`);

      if (Date.now() - lastAuthCheckAt > AUTH_REVALIDATE_INTERVAL_MS) {
        const status = await AuthService.getStatus();
        lastAuthCheckAt = Date.now();
        if (!status.loggedIn) {
          abortedAt = { week: week.startDate, error: 'Auth session expired mid-backfill' };
          logger.error(`Backfill aborted at week ${week.label}: auth expired (re-login required)`);
          break;
        }
      }

      try {
        // 2026-05-09: dropped withRateLimitRetry. In-call retry while
        // the cooldown is already engaged just keeps re-arming it (each
        // failed attempt extends the 30 min). The cooldown gate at the
        // top of ScrapingWorker.run plus the wrapper-level retry on the
        // OUTSIDE (backfill-tick) handles recovery without compounding
        // the rate-limit window.
        const results = await ScrapingWorker.run({
          panels,
          productIds,
          dateRange: { startDate: week.startDate, endDate: week.endDate },
          funnelAttributions,
          forceRecollect,
          skipAuthCheck: true,
        });
        allResults.push({ week: week.label, results });
      } catch (err) {
        if (err instanceof RateLimitError) {
          abortedAt = { week: week.startDate, error: err.message };
          logger.error(`Backfill aborted at week ${week.label} after retries: ${err.message}`);
          break;
        }
        throw err;
      }

      // Delay between weeks to avoid rate limiting (skip delay after last week).
      // Re-jitter per-week so we never hit the next week at exactly the same
      // cadence — looks more like a human picking a date than a bot.
      if (i < weekIntervals.length - 1 && delayBetweenWeeksMs > 0) {
        const wait = jitter(delayBetweenWeeksMs * 0.8, delayBetweenWeeksMs * 1.2);
        logger.info(`[backfill] week ${i + 1} done; pausing ${Math.round(wait / 1000)}s`);
        await new Promise(resolve => setTimeout(resolve, wait));
      }
    }

    // Build summary
    const summary = allResults.map(({ week, results }) => ({
      week,
      products: results.map(r => ({
        productId: r.productId,
        runId: r.runId,
        status: r.status,
        panelsOk: r.panels.filter(p => p.success).length,
        panelsTotal: r.panels.length,
      })),
    }));

    const totalWeeks = weekIntervals.length;
    const completedWeeks = summary.length;
    const successWeeks = summary.filter(s =>
      s.products.every(p => p.status === 'success'),
    ).length;

    if (abortedAt) {
      logger.warn(`Backfill aborted: ${completedWeeks}/${totalWeeks} weeks done; rate-limited at ${abortedAt.week}`);
      res.status(503).json({
        ok: false,
        error: `Rate-limited; aborted at week starting ${abortedAt.week}`,
        rateLimitedAt: abortedAt.week,
        completedWeeks,
        totalWeeks,
        successWeeks,
        resumeFrom: abortedAt.week,
        data: summary,
      });
      return;
    }

    logger.info(`Backfill complete: ${successWeeks}/${totalWeeks} weeks fully successful`);

    res.json({
      ok: true,
      totalWeeks,
      successWeeks,
      data: summary,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Backfill error', { message });
    if (err instanceof RateLimitError) {
      res.status(429).json({ ok: false, error: message, cooldown: getCooldownState() });
      return;
    }
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/scrape/scheduler
 * Get the scheduler status and config.
 */
router.get('/scheduler', requireAuth, (_req: Request, res: Response) => {
  res.json({ ok: true, ...getSchedulerStatus(), cooldown: getCooldownState() });
});

/**
 * PUT /api/scrape/scheduler
 * Update scheduler configuration.
 * Body: { enabled?: boolean, mode?: 'weekly'|'daily', day_of_week?: 0-6, hour?: 0-23, minute?: 0-59 }
 */
router.put('/scheduler', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  try {
    const { enabled, mode, day_of_week, hour, minute } = req.body;
    const update: Record<string, any> = {};
    if (enabled !== undefined) update.enabled = !!enabled;
    if (mode !== undefined && (mode === 'weekly' || mode === 'daily')) update.mode = mode;
    if (day_of_week !== undefined && day_of_week >= 0 && day_of_week <= 6) update.day_of_week = day_of_week;
    if (hour !== undefined && hour >= 0 && hour <= 23) update.hour = hour;
    if (minute !== undefined && minute >= 0 && minute <= 59) update.minute = minute;

    const config = SchedulerConfigModel.update(update);
    reloadScheduler();
    logger.info('[scheduler] Config updated', config);
    res.json({ ok: true, ...getSchedulerStatus() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/scrape/scheduler/tasks
 * List every scheduler task. Each task is one independent timer chain
 * (granularity = what to scrape; cadence = how often it fires).
 */
router.get('/scheduler/tasks', requireAuth, (_req: Request, res: Response) => {
  try {
    res.json({ ok: true, data: SchedulerTaskModel.list() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

const GRANULARITIES: ReadonlyArray<Granularity> = ['weekly', 'monthly', 'daily_funnel', 'daily_funnel_last_touch'];
const CADENCES: ReadonlyArray<Cadence> = ['daily', 'weekly', 'monthly'];

function validateTaskInput(body: any, isCreate: boolean): { ok: true; data: any } | { ok: false; error: string } {
  const out: any = {};
  if (isCreate || body.granularity !== undefined) {
    if (!GRANULARITIES.includes(body.granularity)) return { ok: false, error: `granularity must be one of ${GRANULARITIES.join(',')}` };
    out.granularity = body.granularity;
  }
  if (isCreate || body.cadence !== undefined) {
    if (!CADENCES.includes(body.cadence)) return { ok: false, error: `cadence must be one of ${CADENCES.join(',')}` };
    out.cadence = body.cadence;
  }
  if (body.day_of_week !== undefined) {
    if (body.day_of_week !== null && (body.day_of_week < 0 || body.day_of_week > 6)) {
      return { ok: false, error: 'day_of_week must be 0..6' };
    }
    out.day_of_week = body.day_of_week;
  }
  if (body.day_of_month !== undefined) {
    if (body.day_of_month !== null && (body.day_of_month < 1 || body.day_of_month > 31)) {
      return { ok: false, error: 'day_of_month must be 1..31' };
    }
    out.day_of_month = body.day_of_month;
  }
  if (isCreate || body.hour !== undefined) {
    if (typeof body.hour !== 'number' || body.hour < 0 || body.hour > 23) return { ok: false, error: 'hour must be 0..23' };
    out.hour = body.hour;
  }
  if (isCreate || body.minute !== undefined) {
    if (typeof body.minute !== 'number' || body.minute < 0 || body.minute > 59) return { ok: false, error: 'minute must be 0..59' };
    out.minute = body.minute;
  }
  if (body.enabled !== undefined) out.enabled = body.enabled ? 1 : 0;
  if (body.label !== undefined) out.label = body.label === null ? null : String(body.label).slice(0, 200);
  // Cross-field requirements
  const effectiveGranularity = out.granularity ?? body.granularity;
  const effectiveCadence = out.cadence ?? body.cadence;
  if ((effectiveGranularity === 'daily_funnel' || effectiveGranularity === 'daily_funnel_last_touch') && effectiveCadence !== 'daily') {
    return { ok: false, error: 'daily funnel tasks must use cadence=daily' };
  }
  if (effectiveCadence === 'weekly' && out.day_of_week == null && (!isCreate || body.day_of_week === undefined)) {
    if (isCreate) return { ok: false, error: 'cadence=weekly requires day_of_week (0..6)' };
  }
  if (effectiveCadence === 'monthly' && out.day_of_month == null && (!isCreate || body.day_of_month === undefined)) {
    if (isCreate) return { ok: false, error: 'cadence=monthly requires day_of_month (1..31)' };
  }
  return { ok: true, data: out };
}

/**
 * POST /api/scrape/scheduler/tasks
 * Create a new scheduler task.
 * Body: { granularity, cadence, day_of_week?, day_of_month?, hour, minute, enabled?, label? }
 */
router.post('/scheduler/tasks', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  const v = validateTaskInput(req.body, true);
  if (!v.ok) {
    res.status(400).json({ ok: false, error: v.error });
    return;
  }
  try {
    const task = SchedulerTaskModel.create(v.data);
    reloadTask(task.id);
    logger.info(`[scheduler] Task #${task.id} created`, task);
    res.json({ ok: true, data: task });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

/**
 * PUT /api/scrape/scheduler/tasks/:id
 * Update fields on an existing task. Partial bodies welcome.
 */
router.put('/scheduler/tasks/:id', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    res.status(400).json({ ok: false, error: 'invalid id' });
    return;
  }
  const v = validateTaskInput(req.body, false);
  if (!v.ok) {
    res.status(400).json({ ok: false, error: v.error });
    return;
  }
  try {
    const existing = SchedulerTaskModel.findById(id);
    if (!existing) {
      res.status(404).json({ ok: false, error: `task #${id} not found` });
      return;
    }
    const nextGranularity = v.data.granularity ?? existing.granularity;
    const nextCadence = v.data.cadence ?? existing.cadence;
    if ((nextGranularity === 'daily_funnel' || nextGranularity === 'daily_funnel_last_touch') && nextCadence !== 'daily') {
      res.status(400).json({ ok: false, error: 'daily funnel tasks must use cadence=daily' });
      return;
    }
    if (
      ((existing.granularity === 'weekly' &&
        existing.cadence === 'weekly' &&
        existing.day_of_week === 1) ||
       (existing.granularity === 'daily_funnel' &&
        existing.cadence === 'daily') ||
       (existing.granularity === 'daily_funnel_last_touch' &&
        existing.cadence === 'daily')) &&
      v.data.enabled === 0
    ) {
      res.status(400).json({ ok: false, error: 'default scheduled collections cannot be disabled' });
      return;
    }
    const updated = SchedulerTaskModel.update(id, v.data);
    if (!updated) {
      res.status(404).json({ ok: false, error: `task #${id} not found` });
      return;
    }
    reloadTask(id);
    logger.info(`[scheduler] Task #${id} updated`, updated);
    res.json({ ok: true, data: updated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

/**
 * POST /api/scrape/scheduler/tasks/:id/run
 * Manually fire a configured task right now (bypass the timer). Same code
 * path as the scheduled fire — preflight checks, runs the appropriate
 * collection, records last_run_* on the task. Returns immediately; the
 * actual scrape runs in the background.
 */
router.post('/scheduler/tasks/:id/run', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    res.status(400).json({ ok: false, error: 'invalid id' });
    return;
  }
  const task = SchedulerTaskModel.findById(id);
  if (!task) {
    res.status(404).json({ ok: false, error: `task #${id} not found` });
    return;
  }

  // Cheap preflight so the UI gets an immediate "why-rejected" reason instead
  // of staring at a spinner that silently does nothing inside runX.
  const status = getSchedulerStatus();
  if (status.running) {
    res.status(409).json({ ok: false, error: 'A collection run is already in progress' });
    return;
  }
  const cd = getCooldownState();
  if (cd.active) {
    res.status(429).json({
      ok: false,
      error: `Cooldown active: ${Math.round(cd.remainingMs / 60_000)}m remaining`,
      cooldown: cd,
    });
    return;
  }

  const fn = task.granularity === 'monthly'
    ? runMonthlyCollection
    : task.granularity === 'daily_funnel_last_touch'
      ? runDailyFunnelLastTouchCollection
      : task.granularity === 'daily_funnel'
      ? runDailyFunnelCollection
      : runWeeklyCollection;
  // Fire-and-forget — same as scheduled fires.
  fn()
    .then(result => SchedulerTaskModel.recordRun(id, result.status, result.detail))
    .catch(err => {
      logger.error(`Manual fire of task #${id} crashed: ${err instanceof Error ? err.message : err}`);
      SchedulerTaskModel.recordRun(id, 'error', err instanceof Error ? err.message : String(err));
    });

  logger.info(`[scheduler] Task #${id} fired manually (${task.granularity})`);
  res.json({ ok: true, message: `Task #${id} (${task.granularity}) fired`, taskId: id });
});

/** DELETE /api/scrape/scheduler/tasks/:id */
router.delete('/scheduler/tasks/:id', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    res.status(400).json({ ok: false, error: 'invalid id' });
    return;
  }
  try {
    const ok = SchedulerTaskModel.delete(id);
    if (!ok) {
      res.status(404).json({ ok: false, error: `task #${id} not found` });
      return;
    }
    reloadTask(id); // will clear the timer since the row is gone
    logger.info(`[scheduler] Task #${id} deleted`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

/**
 * POST /api/scrape/trigger
 * Manually trigger a collection run for the latest complete week.
 * Returns immediately; the scrape runs in the background.
 */
router.post('/trigger', requireAuth, requireRole('operator'), async (_req: Request, res: Response) => {
  const status = getSchedulerStatus();
  if (status.running) {
    res.json({ ok: false, error: 'A collection run is already in progress' });
    return;
  }

  const cd = getCooldownState();
  if (cd.active) {
    res.status(429).json({
      ok: false,
      error: `Cooldown active: ${Math.round(cd.remainingMs / 60_000)}m remaining`,
      cooldown: cd,
    });
    return;
  }

  runWeeklyCollection().catch(err => {
    logger.error('Manual trigger failed', { error: String(err) });
  });

  res.json({ ok: true, message: 'Collection triggered' });
});

// ── Full-history backfill (panel-first, one product at a time) ─────────────

import { runProductFullBackfill, planFullBackfill, readProgress } from '@workers/fullBackfill';

/**
 * POST /api/scrape/full-backfill
 * Body: { productId: string, startDate: string (YYYY-MM-DD), dryRun?: boolean }
 *
 * Fires the full-history backfill orchestrator for one product. Returns
 * immediately with the computed plan (number of weeks + months). If dryRun
 * is true, no scrape is started.
 */
router.post('/full-backfill', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  const { productId, startDate, dryRun, maxRanges, forceRecollect } = req.body as {
    productId?: string; startDate?: string; dryRun?: boolean; maxRanges?: number; forceRecollect?: boolean;
  };
  if (!productId || !startDate) {
    res.status(400).json({ ok: false, error: 'productId and startDate are required' });
    return;
  }
  if (!parseLocalDate(startDate)) {
    res.status(400).json({ ok: false, error: 'startDate must be YYYY-MM-DD' });
    return;
  }
  const product = ProductModel.findById(productId);
  if (!product) {
    res.status(404).json({ ok: false, error: `Product not found: ${productId}` });
    return;
  }

  let plan;
  try {
    plan = planFullBackfill(startDate);
  } catch (err) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    return;
  }

  if (dryRun) {
    res.json({ ok: true, dryRun: true, plan });
    return;
  }

  const workerStatus = getScrapingWorkerStatus();
  if (workerStatus.running) {
    res.status(409).json({ ok: false, error: 'ScrapingWorker is already running another job', currentJob: workerStatus });
    return;
  }
  const cd = getCooldownState();
  if (cd.active) {
    res.status(429).json({ ok: false, error: `Cooldown active: ${Math.round(cd.remainingMs / 60_000)}m remaining`, cooldown: cd });
    return;
  }

  // Fire-and-forget. Backend logs + the progress file are the operator's
  // observation channel; the HTTP request returns now.
  runProductFullBackfill({ productId, startDate, maxRanges, forceRecollect }).catch(err => {
    logger.error(`[fullBackfill] ${productId} crashed`, { err: String(err) });
  });

  res.json({ ok: true, started: true, plan, applied: { maxRanges: maxRanges ?? null, forceRecollect: !!forceRecollect } });
});

/**
 * GET /api/scrape/full-backfill/:productId/progress
 * Returns the latest progress file for a product's full-backfill run.
 */
router.get('/full-backfill/:productId/progress', requireAuth, (req: Request, res: Response) => {
  const { productId } = req.params;
  const progress = readProgress(productId);
  if (!progress) {
    res.status(404).json({ ok: false, error: 'No full-backfill progress for this product' });
    return;
  }
  res.json({ ok: true, data: progress });
});

export default router;
