import { Router, Request, Response } from 'express';
import { OverviewModel } from '@models/overviewModel';
import { FunnelModel } from '@models/funnelModel';
import { RevenueModel } from '@models/revenueModel';
import { AddonContentModel } from '@models/addonContentModel';
import { EngagementModel } from '@models/engagementModel';
import { ProductModel } from '@models/productModel';
import { logger } from '@config/logger';
import type { PanelName } from '../types/panels';

const router = Router();

const PANEL_MODELS: Record<PanelName, { find: (pid: string, limit?: number) => any[] }> = {
  overview: OverviewModel,
  funnel: FunnelModel,
  revenue: RevenueModel,
  addon_content: AddonContentModel,
  engagement: EngagementModel,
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
 * GET /api/panels/:productId/all
 * Get all panel data for a product
 */
router.get('/:productId/all', (req: Request, res: Response) => {
  const productId = validateProduct(req, res);
  if (!productId) return;

  try {
    const overview = OverviewModel.find(productId, 1);
    const funnel = FunnelModel.find(productId, 1);
    const revenue = RevenueModel.find(productId, 1);
    const addonContent = AddonContentModel.find(productId, 1);
    const engagement = EngagementModel.find(productId, 1);

    res.json({
      ok: true,
      data: { overview, funnel, revenue, addonContent, engagement },
    });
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
 * GET /api/panels/:productId/funnel?attribution=last-touch+surface&limit=52
 */
router.get('/:productId/funnel', (req: Request, res: Response) => {
  const productId = validateProduct(req, res);
  if (!productId) return;

  const attribution = req.query.attribution as string | undefined;
  const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 1, 1), 100);

  try {
    const data = FunnelModel.find(productId, limit, attribution);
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
 * Generic handler for single-panel GET requests
 */
function handlePanelGet(req: Request, res: Response, panel: PanelName) {
  const productId = validateProduct(req, res);
  if (!productId) return;

  const model = PANEL_MODELS[panel];
  const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 1, 1), 100);

  try {
    const data = model.find(productId, limit);
    res.json({ ok: true, data, total: data.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`Get ${panel} error`, { message });
    res.status(500).json({ ok: false, error: message });
  }
}

export default router;
