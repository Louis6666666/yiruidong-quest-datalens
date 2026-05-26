import { Router, type Request, type Response } from 'express';
import { ShadowTimeseriesModel } from '@models/shadowTimeseriesModel';

const router = Router();

/**
 * GET /api/shadow/:productId/timeseries
 * Query params:
 *   panel       — revenue | engagement | funnel | addon_content (required)
 *   period      — day | week | month (required)
 *   startDate   — YYYY-MM-DD (required)
 *   endDate     — YYYY-MM-DD (required)
 *   attribution — last-touch surface | event surface (funnel only, optional)
 */
router.get('/:productId/timeseries', (req: Request, res: Response) => {
  const { productId } = req.params;
  const { panel, period, startDate, endDate, attribution } = req.query as Record<string, string>;

  if (!panel || !period || !startDate || !endDate) {
    res.status(400).json({ ok: false, error: 'panel, period, startDate, endDate are required' });
    return;
  }

  const validPanels = ['revenue', 'engagement', 'funnel', 'addon_content'];
  const validPeriods = ['day', 'week', 'month'];
  if (!validPanels.includes(panel)) {
    res.status(400).json({ ok: false, error: `panel must be one of: ${validPanels.join(', ')}` });
    return;
  }
  if (!validPeriods.includes(period)) {
    res.status(400).json({ ok: false, error: `period must be one of: ${validPeriods.join(', ')}` });
    return;
  }

  try {
    const rows = ShadowTimeseriesModel.query(productId, panel, period, startDate, endDate, attribution);
    res.json({ ok: true, data: rows, total: rows.length });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

/**
 * GET /api/shadow/:productId/range
 * Returns the earliest and latest available date for a product+panel+period.
 */
router.get('/:productId/range', (req: Request, res: Response) => {
  const { productId } = req.params;
  const { panel, period } = req.query as Record<string, string>;

  if (!panel || !period) {
    res.status(400).json({ ok: false, error: 'panel and period are required' });
    return;
  }

  try {
    const range = ShadowTimeseriesModel.dateRange(productId, panel, period);
    res.json({ ok: true, data: range });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

export default router;
