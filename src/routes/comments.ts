import { Router, Request, Response } from 'express';
import { logger } from '@config/logger';
import { ProductModel } from '@models/productModel';
import {
  COMMENT_DIMENSION_TYPES,
  COMMENT_PROBLEM_TYPES,
  WeeklyCommentModel,
  type CommentDimensionType,
  type CommentProblemType,
  type WeeklyCommentInput,
} from '@models/weeklyCommentModel';
import { requireAuth, requireRole } from '../middleware/auth';

const router = Router();

function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

function parseBody(body: Record<string, unknown>, createdBy?: number): { ok: true; input: WeeklyCommentInput } | { ok: false; error: string } {
  const product_id = typeof body.product_id === 'string' ? body.product_id.trim() : '';
  const week_start = body.week_start;
  const week_end = body.week_end;
  const metric_key = typeof body.metric_key === 'string' ? body.metric_key.trim() : '';
  const dimension_type = typeof body.dimension_type === 'string' ? body.dimension_type : 'total';
  const dimension_value = typeof body.dimension_value === 'string' && body.dimension_value.trim() ? body.dimension_value.trim() : 'all';
  const problem_type = typeof body.problem_type === 'string' ? body.problem_type : 'other';
  const comment_text = typeof body.comment_text === 'string' ? body.comment_text.trim() : '';
  const dataValueRaw = body.data_value;
  const data_value = dataValueRaw == null || dataValueRaw === '' ? null : Number(dataValueRaw);

  if (!product_id) return { ok: false, error: 'product_id required' };
  if (!ProductModel.findById(product_id)) return { ok: false, error: 'product not found' };
  if (!isIsoDate(week_start) || !isIsoDate(week_end)) return { ok: false, error: 'week_start and week_end must be YYYY-MM-DD' };
  if (week_start > week_end) return { ok: false, error: 'week_start must be before or equal to week_end' };
  if (!metric_key) return { ok: false, error: 'metric_key required' };
  if (!COMMENT_DIMENSION_TYPES.includes(dimension_type as CommentDimensionType)) return { ok: false, error: 'invalid dimension_type' };
  if (!COMMENT_PROBLEM_TYPES.includes(problem_type as CommentProblemType)) return { ok: false, error: 'invalid problem_type' };
  if (!comment_text) return { ok: false, error: 'comment_text required' };
  if (data_value != null && !Number.isFinite(data_value)) return { ok: false, error: 'data_value must be numeric' };

  return {
    ok: true,
    input: {
      product_id,
      week_start,
      week_end,
      metric_key,
      dimension_type: dimension_type as CommentDimensionType,
      dimension_value,
      problem_type: problem_type as CommentProblemType,
      comment_text,
      data_value,
      created_by: createdBy ?? null,
    },
  };
}

router.use(requireAuth);

router.get('/', (req: Request, res: Response) => {
  try {
    const comments = WeeklyCommentModel.list({
      productId: req.query.productId as string | undefined,
      weekEnd: req.query.weekEnd as string | undefined,
      metricKey: req.query.metricKey as string | undefined,
      dimensionType: req.query.dimensionType as string | undefined,
      dimensionValue: req.query.dimensionValue as string | undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ ok: true, data: comments, total: comments.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List weekly comments error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const parsed = parseBody(req.body ?? {}, req.user?.id);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const comment = WeeklyCommentModel.create(parsed.input);
    res.status(201).json({ ok: true, data: comment });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Create weekly comment error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.patch('/:id', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    if (!WeeklyCommentModel.findById(id)) {
      res.status(404).json({ ok: false, error: 'comment not found' });
      return;
    }
    const parsed = parseBody(req.body ?? {});
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const comment = WeeklyCommentModel.update(id, parsed.input);
    res.json({ ok: true, data: comment });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Update weekly comment error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.delete('/:id', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const deleted = WeeklyCommentModel.delete(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'comment not found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Delete weekly comment error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

export default router;
