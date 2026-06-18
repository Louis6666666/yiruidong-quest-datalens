import { Router, Request, Response } from 'express';
import { logger } from '@config/logger';
import { ProductModel } from '@models/productModel';
import { TiktokAccountModel } from '@models/tiktokAccountModel';
import { TiktokVideoModel, type TiktokVideoInput } from '@models/tiktokVideoModel';
import { requireRole } from '../middleware/auth';

const router = Router();

function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

function numOrNull(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function parseVideoBody(body: Record<string, unknown>, createdBy?: number): { ok: true; input: TiktokVideoInput } | { ok: false; error: string } {
  const product_id = typeof body.product_id === 'string' && body.product_id.trim() ? body.product_id.trim() : null;
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const published_at = body.published_at;
  const metric_date = body.metric_date;
  const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'manual';
  const source_detail = typeof body.source_detail === 'string' && body.source_detail.trim() ? body.source_detail.trim() : null;
  const video_id = typeof body.video_id === 'string' && body.video_id.trim() ? body.video_id.trim() : null;
  const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : null;
  const account = typeof body.account === 'string' && body.account.trim() ? body.account.trim() : null;
  const source_url = typeof body.source_url === 'string' && body.source_url.trim() ? body.source_url.trim() : url;
  const thumbnail_url = typeof body.thumbnail_url === 'string' && body.thumbnail_url.trim() ? body.thumbnail_url.trim() : null;
  const duration_seconds = numOrNull(body.duration_seconds);
  const views = numOrNull(body.views);
  const likes = numOrNull(body.likes);
  const comments = numOrNull(body.comments);
  const shares = numOrNull(body.shares);
  const subscribers = numOrNull(body.subscribers);
  const avg_view_duration_sec = numOrNull(body.avg_view_duration_sec);
  const retention_rate = numOrNull(body.retention_rate);

  if (product_id && !ProductModel.findById(product_id)) return { ok: false, error: 'product not found' };
  if (!title) return { ok: false, error: 'title required' };
  if (!isIsoDate(published_at)) return { ok: false, error: 'published_at must be YYYY-MM-DD' };
  if (metric_date != null && metric_date !== '' && !isIsoDate(metric_date)) return { ok: false, error: 'metric_date must be YYYY-MM-DD' };
  for (const [key, value] of Object.entries({ duration_seconds, views, likes, comments, shares, subscribers, avg_view_duration_sec, retention_rate })) {
    if (Number.isNaN(value)) return { ok: false, error: `${key} must be numeric` };
  }

  return {
    ok: true,
    input: {
      product_id,
      video_id,
      title,
      url,
      account,
      published_at,
      thumbnail_url,
      duration_seconds,
      source_url,
      metric_date: typeof metric_date === 'string' && metric_date ? metric_date : null,
      source,
      source_detail,
      views,
      likes,
      comments,
      shares,
      subscribers,
      avg_view_duration_sec,
      retention_rate,
      created_by: createdBy ?? null,
    },
  };
}

router.get('/accounts', (_req: Request, res: Response) => {
  try {
    const accounts = TiktokAccountModel.list();
    res.json({ ok: true, data: accounts, total: accounts.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List TikTok accounts error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/videos', (_req: Request, res: Response) => {
  try {
    const videos = TiktokVideoModel.listAll();
    res.json({ ok: true, data: videos, total: videos.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List TikTok videos error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/videos', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const parsed = parseVideoBody(req.body ?? {}, req.user?.id);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const video = TiktokVideoModel.upsert(parsed.input);
    res.status(201).json({ ok: true, data: video });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Create TikTok video error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.delete('/videos/:id', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const deleted = TiktokVideoModel.delete(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'video not found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Delete TikTok video error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

export default router;
