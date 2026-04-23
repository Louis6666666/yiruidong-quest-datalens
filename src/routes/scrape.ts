import { Router, Request, Response } from 'express';
import { ScrapingWorker } from '@workers/scrapingWorker';
import { CollectionRunModel } from '@models/collectionRunModel';
import { logger } from '@config/logger';
import { runWeeklyCollection, getSchedulerStatus, reloadScheduler } from '@workers/scheduler';
import { SchedulerConfigModel } from '@models/schedulerConfigModel';
import type { PanelName } from '../types/panels';
import type { FunnelAttribution } from '@scraper/analyticsCsvClient';
import { addDays, formatDate, parseLocalDate } from '@scraper/analyticsCsvClient';

const router = Router();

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
router.post('/run', async (req: Request, res: Response) => {
  try {
    const { productIds, panels } = req.body as {
      productIds?: string[];
      panels?: PanelName[];
      dateRange?: { startDate?: string; endDate?: string };
      funnelAttributions?: FunnelAttribution[];
    };
    const { dateRange, funnelAttributions } = req.body as {
      dateRange?: { startDate?: string; endDate?: string };
      funnelAttributions?: FunnelAttribution[];
    };

    logger.info('Scrape run triggered', { productIds, panels, dateRange, funnelAttributions });

    const results = await ScrapingWorker.run({
      productIds,
      panels,
      dateRange,
      funnelAttributions,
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
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/scrape/runs
 * Get recent collection run history.
 * Query: ?productId=xxx&limit=20
 */
router.get('/runs', (req: Request, res: Response) => {
  try {
    const { productId, limit } = req.query;
    const limitNum = Math.min(Math.max(parseInt(limit as string, 10) || 20, 1), 100);

    let runs;
    if (productId) {
      runs = CollectionRunModel.findByProduct(productId as string, limitNum);
    } else {
      // Get latest runs across all products
      const { ProductModel } = require('@models/productModel');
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
router.post('/backfill', async (req: Request, res: Response) => {
  try {
    const {
      weeks,
      startDate: startStr,
      endDate: endStr,
      panels,
      productIds,
      funnelAttributions,
      delayBetweenWeeksMs = 10_000,
    } = req.body as {
      weeks?: number;
      startDate?: string;
      endDate?: string;
      panels?: PanelName[];
      productIds?: string[];
      funnelAttributions?: FunnelAttribution[];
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

    for (let i = 0; i < weekIntervals.length; i++) {
      const week = weekIntervals[i];
      logger.info(`Backfill week ${i + 1}/${weekIntervals.length}: ${week.label}`);

      const results = await ScrapingWorker.run({
        panels,
        productIds,
        dateRange: { startDate: week.startDate, endDate: week.endDate },
        funnelAttributions,
        skipAuthCheck: true,
      });

      allResults.push({ week: week.label, results });

      // Delay between weeks to avoid rate limiting (skip delay after last week)
      if (i < weekIntervals.length - 1 && delayBetweenWeeksMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayBetweenWeeksMs));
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

    const totalWeeks = summary.length;
    const successWeeks = summary.filter(s =>
      s.products.every(p => p.status === 'success'),
    ).length;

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
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/scrape/scheduler
 * Get the scheduler status and config.
 */
router.get('/scheduler', (_req: Request, res: Response) => {
  res.json({ ok: true, ...getSchedulerStatus() });
});

/**
 * PUT /api/scrape/scheduler
 * Update scheduler configuration.
 * Body: { enabled?: boolean, mode?: 'weekly'|'daily', day_of_week?: 0-6, hour?: 0-23, minute?: 0-59 }
 */
router.put('/scheduler', (req: Request, res: Response) => {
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
    res.json({ ok: true, config, ...getSchedulerStatus() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * POST /api/scrape/trigger
 * Manually trigger a collection run for the latest complete week.
 * Returns immediately; the scrape runs in the background.
 */
router.post('/trigger', async (_req: Request, res: Response) => {
  const status = getSchedulerStatus();
  if (status.running) {
    res.json({ ok: false, error: 'A collection run is already in progress' });
    return;
  }

  runWeeklyCollection().catch(err => {
    logger.error('Manual trigger failed', { error: String(err) });
  });

  res.json({ ok: true, message: 'Collection triggered' });
});

export default router;
