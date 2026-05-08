import { Router, Request, Response } from 'express';
import { OverviewModel } from '@models/overviewModel';
import { FunnelModel } from '@models/funnelModel';
import { RevenueModel } from '@models/revenueModel';
import { AddonContentModel } from '@models/addonContentModel';
import { EngagementModel } from '@models/engagementModel';
import { ProductModel } from '@models/productModel';
import { aggregateSnapshots } from '@services/panelAggregator';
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

    res.json({
      ok: true,
      data: {
        weeks,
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
 * GET /api/panels/:productId/all
 * Get all panel data for a product.
 * Supports ?startDate=&endDate= for backend aggregation.
 */
router.get('/:productId/all', (req: Request, res: Response) => {
  const productId = validateProduct(req, res);
  if (!productId) return;

  const startDate = req.query.startDate as string | undefined;
  const endDate = req.query.endDate as string | undefined;
  // Default funnel attribution to event-surface (matches the single-product
  // page default). Without this, FunnelModel returns BOTH attributions and
  // aggregateSnapshots picks one nondeterministically — see 2026-05-08
  // review #4.
  const funnelAttribution = (req.query.funnelAttribution as string | undefined) || 'event surface';

  try {
    if (startDate && endDate) {
      const range = { startDate, endDate };
      const overview = aggregateSnapshots(OverviewModel.findByDateRange(productId, startDate, endDate), range);
      const funnel = aggregateSnapshots(FunnelModel.findByDateRange(productId, startDate, endDate, funnelAttribution), range);
      const revenue = aggregateSnapshots(RevenueModel.findByDateRange(productId, startDate, endDate), range);
      const addonContent = aggregateSnapshots(AddonContentModel.findByDateRange(productId, startDate, endDate), range);
      const engagement = aggregateSnapshots(EngagementModel.findByDateRange(productId, startDate, endDate), range);

      res.json({
        ok: true,
        data: {
          overview: overview ? [overview] : [],
          funnel: funnel ? [funnel] : [],
          revenue: revenue ? [revenue] : [],
          addonContent: addonContent ? [addonContent] : [],
          engagement: engagement ? [engagement] : [],
          _funnelAttribution: funnelAttribution,
        },
      });
    } else {
      const overview = OverviewModel.find(productId, 1);
      // Single most-recent snapshot for non-range path: filter by attribution
      // first, then take latest. find(productId, 1) alone could return the
      // wrong attribution.
      const funnel = FunnelModel.find(productId, 4)
        .filter((r: any) => r.attribution === funnelAttribution)
        .slice(0, 1);
      const revenue = RevenueModel.find(productId, 1);
      const addonContent = AddonContentModel.find(productId, 1);
      const engagement = EngagementModel.find(productId, 1);

      res.json({
        ok: true,
        data: { overview, funnel, revenue, addonContent, engagement, _funnelAttribution: funnelAttribution },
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

  const attribution = req.query.attribution as string | undefined;
  const startDate = req.query.startDate as string | undefined;
  const endDate = req.query.endDate as string | undefined;

  try {
    let data: any[];
    if (startDate && endDate) {
      const snapshots = FunnelModel.findByDateRange(productId, startDate, endDate, attribution);
      const aggregated = aggregateSnapshots(snapshots, { startDate, endDate });
      data = aggregated ? [aggregated] : [];
    } else {
      const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 1, 1), 100);
      data = FunnelModel.find(productId, limit, attribution);
    }
    res.json({ ok: true, data, total: data.length });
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

  try {
    let data: any[];
    if (startDate && endDate) {
      const snapshots = model.findByDateRange(productId, startDate, endDate);
      const aggregated = aggregateSnapshots(snapshots, { startDate, endDate });
      data = aggregated ? [aggregated] : [];
    } else {
      const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 1, 1), 100);
      data = model.find(productId, limit);
    }
    res.json({ ok: true, data, total: data.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`Get ${panel} error`, { message });
    res.status(500).json({ ok: false, error: message });
  }
}

export default router;
