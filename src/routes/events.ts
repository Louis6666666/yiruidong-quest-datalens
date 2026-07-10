import { Router, Request, Response } from 'express';
import { logger } from '@config/logger';
import { ProductModel } from '@models/productModel';
import { EVENT_TYPES, ProductEventModel, type ProductEventInput, type ProductEventType } from '@models/productEventModel';
import { requireAuth, requireRole } from '../middleware/auth';

const router = Router();

function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

function parseEventBody(body: Record<string, unknown>, createdBy?: number): { ok: true; input: ProductEventInput } | { ok: false; error: string } {
  const product_id = typeof body.product_id === 'string' ? body.product_id.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const event_type = typeof body.event_type === 'string' ? body.event_type : 'other';
  const start_date = body.start_date;
  const end_date = body.end_date;
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null;
  const color = typeof body.color === 'string' && body.color.trim() ? body.color.trim() : null;

  if (!product_id) return { ok: false, error: 'product_id required' };
  if (!ProductModel.findById(product_id)) return { ok: false, error: 'product not found' };
  if (!title) return { ok: false, error: 'title required' };
  if (!EVENT_TYPES.includes(event_type as ProductEventType)) return { ok: false, error: 'invalid event_type' };
  if (!isIsoDate(start_date) || !isIsoDate(end_date)) return { ok: false, error: 'start_date and end_date must be YYYY-MM-DD' };
  if (start_date > end_date) return { ok: false, error: 'start_date must be before or equal to end_date' };
  if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) return { ok: false, error: 'color must be #RRGGBB' };

  return {
    ok: true,
    input: {
      product_id,
      title,
      event_type: event_type as ProductEventType,
      start_date,
      end_date,
      note,
      color,
      created_by: createdBy ?? null,
    },
  };
}

router.get('/products/:productId/events', requireAuth, (req: Request, res: Response) => {
  try {
    const productId = req.params.productId;
    if (!ProductModel.findById(productId)) {
      res.status(404).json({ ok: false, error: 'product not found' });
      return;
    }
    const events = ProductEventModel.listByProduct(productId);
    res.json({ ok: true, data: events, total: events.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List product events error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/events', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  try {
    const parsed = parseEventBody(req.body ?? {}, req.user?.id);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const event = ProductEventModel.create(parsed.input);
    res.status(201).json({ ok: true, data: event });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Create product event error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.patch('/events/:id', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    if (!ProductEventModel.findById(id)) {
      res.status(404).json({ ok: false, error: 'event not found' });
      return;
    }
    const parsed = parseEventBody(req.body ?? {});
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const event = ProductEventModel.update(id, parsed.input);
    res.json({ ok: true, data: event });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Update product event error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.delete('/products/:productId/events', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  try {
    const productId = req.params.productId;
    if (!ProductModel.findById(productId)) {
      res.status(404).json({ ok: false, error: 'product not found' });
      return;
    }
    const deleted = ProductEventModel.deleteByProduct(productId);
    res.json({ ok: true, deleted });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Delete product events error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.delete('/events/:id', requireAuth, requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const deleted = ProductEventModel.delete(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'event not found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Delete product event error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

export default router;
