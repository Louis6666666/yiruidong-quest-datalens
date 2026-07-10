import { Router, Request, Response } from 'express';
import { logger } from '@config/logger';
import { ProductModel } from '@models/productModel';
import { TiktokAccountModel, type TiktokAccountInput } from '@models/tiktokAccountModel';
import { TiktokVideoModel, type TiktokVideoInput } from '@models/tiktokVideoModel';
import {
  buildTiktokOAuthUrl,
  createTiktokOAuthChallenge,
  exchangeTiktokOAuthCode,
  fetchTiktokUserInfo,
  fetchTiktokVideos,
  parseTiktokOAuthState,
  tiktokConfigured,
} from '@services/tiktokApi';
import { requireAuth, requireRole } from '../middleware/auth';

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
  const active_count = numOrNull(body.active_count);
  const active_rate = numOrNull(body.active_rate);
  const completion_3s_rate = numOrNull(body.completion_3s_rate);
  const apv = numOrNull(body.apv);

  if (product_id && !ProductModel.findById(product_id)) return { ok: false, error: 'product not found' };
  if (!title) return { ok: false, error: 'title required' };
  if (!isIsoDate(published_at)) return { ok: false, error: 'published_at must be YYYY-MM-DD' };
  if (metric_date != null && metric_date !== '' && !isIsoDate(metric_date)) return { ok: false, error: 'metric_date must be YYYY-MM-DD' };
  for (const [key, value] of Object.entries({
    duration_seconds,
    views,
    likes,
    comments,
    shares,
    subscribers,
    avg_view_duration_sec,
    retention_rate,
    active_count,
    active_rate,
    completion_3s_rate,
    apv,
  })) {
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
      active_count,
      active_rate,
      completion_3s_rate,
      apv,
      created_by: createdBy ?? null,
    },
  };
}

function parseAccountBody(body: Record<string, unknown>, createdBy?: number): { ok: true; input: TiktokAccountInput } | { ok: false; error: string } {
  const product_id = typeof body.product_id === 'string' && body.product_id.trim() ? body.product_id.trim() : null;
  const display_name = typeof body.display_name === 'string' ? body.display_name.trim() : '';
  const source_url = typeof body.source_url === 'string' ? body.source_url.trim() : '';
  const handle = typeof body.handle === 'string' && body.handle.trim() ? body.handle.trim() : null;
  const sync_enabled = body.sync_enabled == null ? true : body.sync_enabled === true || body.sync_enabled === 'true' || body.sync_enabled === '1' || body.sync_enabled === 1;

  if (product_id && !ProductModel.findById(product_id)) return { ok: false, error: 'product not found' };
  if (!display_name) return { ok: false, error: 'display_name required' };
  if (!source_url) return { ok: false, error: 'source_url required' };

  return { ok: true, input: { product_id, display_name, source_url, handle, sync_enabled, created_by: createdBy ?? null } };
}

function dateFromUnix(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(Number(seconds))) return new Date().toISOString().slice(0, 10);
  return new Date(Number(seconds) * 1000).toISOString().slice(0, 10);
}

router.get('/oauth/callback', async (req: Request, res: Response) => {
  try {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const accountId = parseTiktokOAuthState(state);
    if (!code) {
      res.status(400).send('Missing OAuth code');
      return;
    }
    if (!accountId) {
      res.status(400).send('Missing or invalid TikTok account state');
      return;
    }
    const account = TiktokAccountModel.findById(accountId);
    if (!account || account.oauth_state !== state || !account.oauth_code_verifier) {
      res.status(400).send('Missing or invalid TikTok account state');
      return;
    }
    const token = await exchangeTiktokOAuthCode(code, account.oauth_code_verifier);
    let user;
    try {
      user = await fetchTiktokUserInfo(token.access_token);
    } catch (userErr) {
      logger.warn('TikTok OAuth token saved without user info', { message: userErr instanceof Error ? userErr.message : String(userErr) });
    }
    TiktokAccountModel.saveOAuthTokens(accountId, {
      ...token,
      union_id: user?.union_id,
      avatar_url: user?.avatar_url,
      display_name: user?.display_name,
    });
    res.send(`
      <!doctype html>
      <meta charset="utf-8">
      <title>TikTok connected</title>
      <body style="font-family: system-ui; background:#111; color:#eee; padding:32px">
        <h1>TikTok connected</h1>
        <p>Account ${accountId} is connected. You can close this tab and return to Quest DataLens.</p>
      </body>
    `);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('TikTok oauth callback error', { message });
    res.status(500).send(`TikTok OAuth failed: ${message}`);
  }
});

router.use(requireAuth);

router.get('/oauth/status', (_req: Request, res: Response) => {
  res.json({ ok: true, data: { configured: tiktokConfigured() } });
});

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

router.post('/accounts', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const parsed = parseAccountBody(req.body ?? {}, req.user?.id);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const account = TiktokAccountModel.create(parsed.input);
    res.status(201).json({ ok: true, data: account });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Create TikTok account error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/accounts/:id/oauth/start', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0 || !TiktokAccountModel.findById(id)) {
      res.status(404).json({ ok: false, error: 'account not found' });
      return;
    }
    const challenge = createTiktokOAuthChallenge(id);
    TiktokAccountModel.saveOAuthChallenge(id, {
      state: challenge.state,
      code_verifier: challenge.code_verifier,
    });
    res.json({ ok: true, data: { url: buildTiktokOAuthUrl(challenge) } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('TikTok oauth start error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/accounts/:id/sync-videos', requireRole('operator'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  try {
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const account = TiktokAccountModel.findById(id);
    if (!account) {
      res.status(404).json({ ok: false, error: 'account not found' });
      return;
    }
    TiktokAccountModel.markSync(id, 'syncing');
    const limit = Math.max(1, Math.min(100, Number(req.body?.limit || 20) || 20));
    const videos = await fetchTiktokVideos(account, limit);
    const imported = videos.map(v => TiktokVideoModel.upsert({
      product_id: account.product_id,
      tiktok_account_id: account.id,
      video_id: v.id,
      title: v.title || v.video_description || v.id,
      url: v.share_url ?? null,
      account: account.display_name,
      published_at: dateFromUnix(v.create_time),
      thumbnail_url: v.cover_image_url ?? null,
      duration_seconds: v.duration ?? null,
      source_url: account.source_url,
      metric_date: new Date().toISOString().slice(0, 10),
      source: 'tiktok_display_api',
      source_detail: 'TikTok Display API video.list',
      views: v.view_count ?? null,
      likes: v.like_count ?? null,
      comments: v.comment_count ?? null,
      shares: v.share_count ?? null,
      created_by: req.user?.id ?? null,
    }));
    TiktokAccountModel.markSync(id, 'success');
    res.json({ ok: true, data: { account: TiktokAccountModel.findById(id), videos: imported }, total: imported.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (Number.isInteger(id) && id > 0) TiktokAccountModel.markSync(id, 'error', message);
    logger.error('Sync TikTok videos error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/videos', (_req: Request, res: Response) => {
  try {
    const productId = _req.query.productId as string | undefined;
    if (productId) {
      if (!ProductModel.findById(productId)) {
        res.status(404).json({ ok: false, error: 'product not found' });
        return;
      }
      const videos = TiktokVideoModel.listByProduct(productId);
      res.json({ ok: true, data: videos, total: videos.length });
      return;
    }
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
