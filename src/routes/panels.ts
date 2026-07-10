import { Router, Request, Response } from 'express';
import { OverviewModel } from '@models/overviewModel';
import { FunnelModel } from '@models/funnelModel';
import { RevenueModel } from '@models/revenueModel';
import { AddonContentModel } from '@models/addonContentModel';
import { EngagementModel } from '@models/engagementModel';
import { ProductModel } from '@models/productModel';
import { aggregateSnapshots } from '@services/panelAggregator';
import { getPreferredFunnelAttribution } from '@services/rawMetricProjector';
import { logger } from '@config/logger';
import { getDb } from '@config/database';
import type { PanelName } from '../types/panels';
import { requireAuth } from '../middleware/auth';

const router = Router();
// Every panel endpoint reads sensitive product data; viewer is the floor.
router.use(requireAuth);

interface PanelModel {
  find: (pid: string, limit?: number, ...args: any[]) => any[];
  findByDateRange: (pid: string, startDate: string, endDate: string, ...args: any[]) => any[];
}

const PANEL_MODELS: Record<PanelName, PanelModel> = {
  overview: OverviewModel,
  funnel: FunnelModel,
  revenue: RevenueModel,
  addon_content: AddonContentModel,
  engagement: EngagementModel,
};

const PANEL_TABLES: Record<PanelName, string> = {
  overview: 'panel_overview',
  funnel: 'panel_funnel',
  revenue: 'panel_revenue',
  addon_content: 'panel_addon_content',
  engagement: 'panel_engagement',
};

type Granularity = 'weekly' | 'monthly';

/**
 * Parse ?granularity=weekly|monthly. Defaults to 'weekly'. Anything else also
 * falls back to weekly so old callers keep working.
 */
function parseGranularity(req: Request): Granularity {
  return (req.query.granularity as string) === 'monthly' ? 'monthly' : 'weekly';
}

/**
 * Filter raw model rows to the requested granularity. period_days=7 is the
 * canonical weekly snapshot; period_days in [28,31] is the monthly aggregate
 * scraped by the no-CSV monthly path (see feedback_monthly_no_csv.md).
 */
function filterByGranularity<T extends { period_days?: number }>(rows: T[], g: Granularity): T[] {
  if (g === 'monthly') return rows.filter(r => (r.period_days ?? 7) >= 28 && (r.period_days ?? 7) <= 31);
  return rows.filter(r => (r.period_days ?? 7) === 7);
}

function resolveFunnelAttribution(productId: string, granularity: Granularity, explicit?: string, snapshotDate?: string): string {
  if (explicit) return explicit;
  if (snapshotDate) {
    return getPreferredFunnelAttribution(productId, snapshotDate, granularity === 'monthly' ? 'month' : 'week');
  }
  const row = getDb().prepare(`
    SELECT preferred_attribution
    FROM funnel_attribution_status
    WHERE product_id=? AND period=?
    ORDER BY snapshot_date DESC
    LIMIT 1
  `).get(productId, granularity === 'monthly' ? 'month' : 'week') as { preferred_attribution?: string } | undefined;
  return row?.preferred_attribution ?? 'last-touch surface';
}

/**
 * Validate productId exists, return 404 if not
 */
function validateProduct(req: Request, res: Response): string | null {
  const { productId } = req.params;
  if (!productId) {
    res.status(400).json({ ok: false, error: 'Missing productId' });
    return null;
  }
  const product = ProductModel.findById(productId);
  if (!product) {
    res.status(404).json({ ok: false, error: 'Product not found' });
    return null;
  }
  return productId;
}

/**
 * GET /api/panels/:productId/weeks
 * Returns available snapshot weeks for a product across all panels.
 * Response: { ok: true, data: { weeks: string[], earliest: string, latest: string } }
 */
router.get('/:productId/weeks', (req: Request, res: Response) => {
  const productId = validateProduct(req, res);
  if (!productId) return;

  try {
    const panel = req.query.panel as string | undefined;
    let weeks: string[];

    // period_days=7 only — legacy 28-day monthly snapshots would poison
    // the "latest week" default selection (see panel_engagement etc.)
    if (panel && panel in PANEL_TABLES) {
      const table = PANEL_TABLES[panel as PanelName];
      const rows = getDb()
        .prepare(`SELECT DISTINCT snapshot_date FROM ${table} WHERE product_id=? AND period_days=7 ORDER BY snapshot_date DESC`)
        .all(productId) as { snapshot_date: string }[];
      weeks = rows.map(r => r.snapshot_date);
    } else {
      // Union across all panel tables
      const rows = getDb()
        .prepare(`
          SELECT DISTINCT snapshot_date FROM (
            SELECT snapshot_date FROM panel_overview      WHERE product_id=? AND period_days=7
            UNION SELECT snapshot_date FROM panel_funnel       WHERE product_id=? AND period_days=7
            UNION SELECT snapshot_date FROM panel_revenue      WHERE product_id=? AND period_days=7
            UNION SELECT snapshot_date FROM panel_addon_content WHERE product_id=? AND period_days=7
            UNION SELECT snapshot_date FROM panel_engagement   WHERE product_id=? AND period_days=7
          ) ORDER BY snapshot_date DESC
        `)
        .all(productId, productId, productId, productId, productId) as { snapshot_date: string }[];
      weeks = rows.map(r => r.snapshot_date);
    }

    const defaultRow = !panel
      ? getDb()
        .prepare(`
          SELECT o.snapshot_date
          FROM panel_overview o
          JOIN panel_funnel f
            ON f.product_id = o.product_id
           AND f.snapshot_date = o.snapshot_date
           AND f.period_days = 7
          JOIN panel_engagement e
            ON e.product_id = o.product_id
           AND e.snapshot_date = o.snapshot_date
           AND e.period_days = 7
          WHERE o.product_id = ?
            AND o.period_days = 7
          ORDER BY o.snapshot_date DESC
          LIMIT 1
        `)
        .get(productId) as { snapshot_date: string } | undefined
      : undefined;
    const defaultWeek = defaultRow?.snapshot_date || weeks[0] || null;

    res.json({
      ok: true,
      data: {
        weeks,
        defaultWeek,
        earliest: weeks[weeks.length - 1] || null,
        latest: weeks[0] || null,
        count: weeks.length,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Get weeks error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/panels/:productId/months
 * Returns available monthly snapshot dates (period_days in 28..31) for a
 * product across all panels. Mirror of /weeks for the monthly granularity.
 * Response: { ok: true, data: { months: string[], earliest, latest, count } }
 */
router.get('/:productId/months', (req: Request, res: Response) => {
  const productId = validateProduct(req, res);
  if (!productId) return;

  try {
    const panel = req.query.panel as string | undefined;
    let months: string[];
    if (panel && panel in PANEL_TABLES) {
      const table = PANEL_TABLES[panel as PanelName];
      const rows = getDb()
        .prepare(`SELECT DISTINCT snapshot_date FROM ${table} WHERE product_id=? AND period_days BETWEEN 28 AND 31 ORDER BY snapshot_date DESC`)
        .all(productId) as { snapshot_date: string }[];
      months = rows.map(r => r.snapshot_date);
    } else {
      const rows = getDb()
        .prepare(`
          SELECT DISTINCT snapshot_date FROM (
            SELECT snapshot_date FROM panel_overview      WHERE product_id=? AND period_days BETWEEN 28 AND 31
            UNION SELECT snapshot_date FROM panel_funnel       WHERE product_id=? AND period_days BETWEEN 28 AND 31
            UNION SELECT snapshot_date FROM panel_revenue      WHERE product_id=? AND period_days BETWEEN 28 AND 31
            UNION SELECT snapshot_date FROM panel_addon_content WHERE product_id=? AND period_days BETWEEN 28 AND 31
            UNION SELECT snapshot_date FROM panel_engagement   WHERE product_id=? AND period_days BETWEEN 28 AND 31
          ) ORDER BY snapshot_date DESC
        `)
        .all(productId, productId, productId, productId, productId) as { snapshot_date: string }[];
      months = rows.map(r => r.snapshot_date);
    }
    res.json({
      ok: true,
      data: {
        months,
        earliest: months[months.length - 1] || null,
        latest: months[0] || null,
        count: months.length,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Get months error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/panels/:productId/all
 * Get all panel data for a product.
 * Supports ?startDate=&endDate= for backend aggregation.
 */
router.get('/:productId/all', (req: Request, res: Response) => {
  const productId = validateProduct(req, res);
  if (!productId) return;

  const startDate = req.query.startDate as string | undefined;
  const endDate = req.query.endDate as string | undefined;
  const granularity = parseGranularity(req);
  // Default is canonical last-touch, but if last-touch for the requested period
  // is not mature yet the raw attribution status can route to event fallback.
  const explicitFunnelAttribution = req.query.funnelAttribution as string | undefined;
  const funnelAttribution = resolveFunnelAttribution(productId, granularity, explicitFunnelAttribution, endDate);

  function pick<T>(rows: T[], range?: { startDate: string; endDate: string }): T[] {
    const filtered = filterByGranularity(rows as any[], granularity);
    if (granularity === 'monthly' || !range) return filtered as T[];
    const agg = aggregateSnapshots(filtered, range);
    return (agg ? [agg] : []) as T[];
  }

  try {
    if (startDate && endDate) {
      const range = { startDate, endDate };
      const overview = pick(OverviewModel.findByDateRange(productId, startDate, endDate), range);
      const funnel = pick(FunnelModel.findByDateRange(productId, startDate, endDate, funnelAttribution), range);
      const revenue = pick(RevenueModel.findByDateRange(productId, startDate, endDate), range);
      const addonContent = pick(AddonContentModel.findByDateRange(productId, startDate, endDate), range);
      const engagement = pick(EngagementModel.findByDateRange(productId, startDate, endDate), range);

      res.json({
        ok: true,
        data: {
          overview, funnel, revenue, addonContent, engagement,
          _funnelAttribution: funnelAttribution,
          _granularity: granularity,
        },
      });
    } else {
      // No date range: pull recent rows and filter to granularity. Pull more
      // than 1 since the latest row in DB might be the wrong granularity.
      const pullN = granularity === 'monthly' ? 24 : 4;
      const overview = filterByGranularity(OverviewModel.find(productId, pullN), granularity).slice(0, 1);
      const funnel = filterByGranularity(FunnelModel.find(productId, pullN * 2), granularity)
        .filter((r: any) => r.attribution === funnelAttribution)
        .slice(0, 1);
      const revenue = filterByGranularity(RevenueModel.find(productId, pullN), granularity).slice(0, 1);
      const addonContent = filterByGranularity(AddonContentModel.find(productId, pullN), granularity).slice(0, 1);
      const engagement = filterByGranularity(EngagementModel.find(productId, pullN), granularity).slice(0, 1);

      res.json({
        ok: true,
        data: {
          overview, funnel, revenue, addonContent, engagement,
          _funnelAttribution: funnelAttribution,
          _granularity: granularity,
        },
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Get all panels error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/panels/:productId/history
 * Get historical data for a specific panel
 * Query params: panel (required), limit (optional, default 30)
 */
router.get('/:productId/history', (req: Request, res: Response) => {
  const productId = validateProduct(req, res);
  if (!productId) return;

  const { panel, limit } = req.query;
  if (!panel || !(panel as string in PANEL_MODELS)) {
    res.status(400).json({
      ok: false,
      error: `Invalid panel. Must be one of: ${Object.keys(PANEL_MODELS).join(', ')}`,
    });
    return;
  }

  const model = PANEL_MODELS[panel as PanelName];
  const limitNum = Math.min(Math.max(parseInt(limit as string, 10) || 30, 1), 365);

  try {
    const data = model.find(productId, limitNum);
    res.json({ ok: true, data, total: data.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Get panel history error', { message, panel });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/panels/:productId/overview
 */
router.get('/:productId/overview', (req: Request, res: Response) => {
  handlePanelGet(req, res, 'overview');
});

/**
 * GET /api/panels/:productId/funnel?attribution=last-touch+surface&startDate=&endDate=
 */
router.get('/:productId/funnel', (req: Request, res: Response) => {
  const productId = validateProduct(req, res);
  if (!productId) return;

  const startDate = req.query.startDate as string | undefined;
  const endDate = req.query.endDate as string | undefined;
  const granularity = parseGranularity(req);
  const attribution = resolveFunnelAttribution(
    productId,
    granularity,
    req.query.attribution as string | undefined,
    endDate,
  );

  try {
    let data: any[];
    if (startDate && endDate) {
      const snapshots = filterByGranularity(
        FunnelModel.findByDateRange(productId, startDate, endDate, attribution),
        granularity,
      );
      if (granularity === 'monthly') {
        data = snapshots;
      } else {
        const aggregated = aggregateSnapshots(snapshots, { startDate, endDate });
        data = aggregated ? [aggregated] : [];
      }
    } else {
      const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 1, 1), 100);
      const pullN = granularity === 'monthly' ? Math.max(limit, 24) : limit;
      data = filterByGranularity(FunnelModel.find(productId, pullN, attribution), granularity).slice(0, limit);
    }
    res.json({ ok: true, data, total: data.length, _granularity: granularity, _funnelAttribution: attribution });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Get funnel error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/panels/:productId/revenue
 */
router.get('/:productId/revenue', (req: Request, res: Response) => {
  handlePanelGet(req, res, 'revenue');
});

/**
 * GET /api/panels/:productId/addon-content
 */
router.get('/:productId/addon-content', (req: Request, res: Response) => {
  handlePanelGet(req, res, 'addon_content');
});

/**
 * GET /api/panels/:productId/engagement
 */
router.get('/:productId/engagement', (req: Request, res: Response) => {
  handlePanelGet(req, res, 'engagement');
});

/**
 * Generic handler for single-panel GET requests.
 * Supports ?startDate=&endDate= for backend aggregation across multiple weeks.
 * Without date params, returns the latest snapshot (or up to ?limit= snapshots).
 */
function handlePanelGet(req: Request, res: Response, panel: PanelName) {
  const productId = validateProduct(req, res);
  if (!productId) return;

  const model = PANEL_MODELS[panel];
  const startDate = req.query.startDate as string | undefined;
  const endDate = req.query.endDate as string | undefined;
  const granularity = parseGranularity(req);

  try {
    let data: any[];
    if (startDate && endDate) {
      const snapshots = filterByGranularity(model.findByDateRange(productId, startDate, endDate), granularity);
      if (granularity === 'monthly') {
        // Monthly rows are already the natural-month aggregate (the scrape
        // ran with date_range = the whole month). No backend aggregation —
        // pass through as-is.
        data = snapshots;
      } else {
        const aggregated = aggregateSnapshots(snapshots, { startDate, endDate });
        data = aggregated ? [aggregated] : [];
      }
    } else {
      const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 1, 1), 100);
      data = filterByGranularity(model.find(productId, Math.max(limit, granularity === 'monthly' ? 24 : 1)), granularity).slice(0, limit);
    }
    res.json({ ok: true, data, total: data.length, _granularity: granularity });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`Get ${panel} error`, { message });
    res.status(500).json({ ok: false, error: message });
  }
}

export default router;
