import { Router, Request, Response } from 'express';
import { logger } from '@config/logger';
import { ProductModel } from '@models/productModel';
import { YoutubeChannelModel, type YoutubeChannelInput } from '@models/youtubeChannelModel';
import { YoutubeOAuthModel } from '@models/youtubeOAuthModel';
import { YoutubeVideoModel, type YoutubeMetricInput, type YoutubeVideoInput } from '@models/youtubeVideoModel';
import {
  buildYoutubeOAuthUrl,
  exchangeYoutubeOAuthCode,
  fetchChannelDailyAudience,
  fetchVideoDailyAnalytics,
  youtubeAnalyticsAuthorized,
  youtubeAnalyticsConfigured,
} from '@services/youtubeAnalyticsApi';
import { fetchYoutubeDataApiVideos, youtubeDataApiConfigured } from '@services/youtubeDataApi';
import { fetchYoutubePublicVideos, fetchYoutubeVideo } from '@services/youtubePublicScraper';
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

function parseBody(body: Record<string, unknown>, createdBy?: number): { ok: true; input: YoutubeVideoInput } | { ok: false; error: string } {
  const product_id = typeof body.product_id === 'string' && body.product_id.trim() ? body.product_id.trim() : null;
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const published_at = body.published_at;
  const metric_date = body.metric_date;
  const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'manual_override';
  const source_detail = typeof body.source_detail === 'string' && body.source_detail.trim() ? body.source_detail.trim() : null;
  const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : null;
  const video_id = typeof body.video_id === 'string' && body.video_id.trim() ? body.video_id.trim() : null;
  const channel = typeof body.channel === 'string' && body.channel.trim() ? body.channel.trim() : null;
  const video_type = typeof body.video_type === 'string' && body.video_type.trim() ? body.video_type.trim() : 'promo';
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null;
  const views = numOrNull(body.views);
  const impressions = numOrNull(body.impressions);
  const ctr = numOrNull(body.ctr);
  const avg_view_duration_sec = numOrNull(body.avg_view_duration_sec);
  const retention_rate = numOrNull(body.retention_rate);
  const subscribers = numOrNull(body.subscribers);
  const likes = numOrNull(body.likes);
  const comments = numOrNull(body.comments);
  const shares = numOrNull(body.shares);

  if (product_id && !ProductModel.findById(product_id)) return { ok: false, error: 'product not found' };
  if (!title) return { ok: false, error: 'title required' };
  if (!isIsoDate(published_at)) return { ok: false, error: 'published_at must be YYYY-MM-DD' };
  if (metric_date != null && metric_date !== '' && !isIsoDate(metric_date)) return { ok: false, error: 'metric_date must be YYYY-MM-DD' };
  for (const [key, value] of Object.entries({ views, impressions, ctr, avg_view_duration_sec, retention_rate, subscribers, likes, comments, shares })) {
    if (Number.isNaN(value)) return { ok: false, error: `${key} must be numeric` };
  }

  return {
    ok: true,
    input: {
      product_id,
      title,
      published_at,
      metric_date: typeof metric_date === 'string' && metric_date ? metric_date : null,
      source,
      source_detail,
      url,
      video_id,
      channel,
      video_type,
      note,
      views,
      impressions,
      ctr,
      avg_view_duration_sec,
      retention_rate,
      subscribers,
      likes,
      comments,
      shares,
      created_by: createdBy ?? null,
    },
  };
}

function parseMetricBody(body: Record<string, unknown>): { ok: true; input: YoutubeMetricInput } | { ok: false; error: string } {
  const metric_date = body.metric_date;
  const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'manual_override';
  const source_detail = typeof body.source_detail === 'string' && body.source_detail.trim() ? body.source_detail.trim() : null;
  const views = numOrNull(body.views);
  const impressions = numOrNull(body.impressions);
  const ctr = numOrNull(body.ctr);
  const avg_view_duration_sec = numOrNull(body.avg_view_duration_sec);
  const retention_rate = numOrNull(body.retention_rate);
  const subscribers = numOrNull(body.subscribers);
  const likes = numOrNull(body.likes);
  const comments = numOrNull(body.comments);
  const shares = numOrNull(body.shares);

  if (!isIsoDate(metric_date)) return { ok: false, error: 'metric_date must be YYYY-MM-DD' };
  for (const [key, value] of Object.entries({ views, impressions, ctr, avg_view_duration_sec, retention_rate, subscribers, likes, comments, shares })) {
    if (Number.isNaN(value)) return { ok: false, error: `${key} must be numeric` };
  }

  return {
    ok: true,
    input: { metric_date, source, source_detail, views, impressions, ctr, avg_view_duration_sec, retention_rate, subscribers, likes, comments, shares },
  };
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (quoted) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some(v => v !== '')) rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some(v => v !== '')) rows.push(row);
  return rows;
}

function parseNumberText(v: string | undefined): number | null {
  if (!v) return null;
  const n = Number(String(v).replace(/,/g, '').replace(/%$/, '').trim());
  return Number.isFinite(n) ? n : null;
}

function csvObjects(text: string): Record<string, string>[] {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map(row => Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ''])));
}

function parseChannelBody(body: Record<string, unknown>, createdBy?: number): { ok: true; input: YoutubeChannelInput } | { ok: false; error: string } {
  const product_id = typeof body.product_id === 'string' && body.product_id.trim() ? body.product_id.trim() : null;
  const display_name = typeof body.display_name === 'string' ? body.display_name.trim() : '';
  const source_url = typeof body.source_url === 'string' ? body.source_url.trim() : '';
  const channel_id = typeof body.channel_id === 'string' && body.channel_id.trim() ? body.channel_id.trim() : null;
  const handle = typeof body.handle === 'string' && body.handle.trim() ? body.handle.trim() : null;
  const video_type = typeof body.video_type === 'string' && body.video_type.trim() ? body.video_type.trim() : 'promo';
  const sync_enabled = body.sync_enabled == null ? true : body.sync_enabled === true || body.sync_enabled === 'true' || body.sync_enabled === '1' || body.sync_enabled === 1;
  const next_sync_at = typeof body.next_sync_at === 'string' && body.next_sync_at.trim() ? body.next_sync_at.trim() : null;

  if (product_id && !ProductModel.findById(product_id)) return { ok: false, error: 'product not found' };
  if (!display_name) return { ok: false, error: 'display_name required' };
  if (!source_url) return { ok: false, error: 'source_url required' };

  return {
    ok: true,
    input: { product_id, display_name, source_url, channel_id, handle, video_type, sync_enabled, next_sync_at, created_by: createdBy ?? null },
  };
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDaysIso(dateString: string, delta: number): string {
  const date = new Date(`${dateString}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function youtubeStudioAudiencePeriod(): { startDate: string; endDate: string } {
  const endDate = addDaysIso(todayIso(), -2);
  return { startDate: addDaysIso(endDate, -27), endDate };
}

function parseYoutubeSyncLimit(raw: unknown): number {
  const n = Number(raw || 5000);
  return Math.max(1, Math.min(5000, Number.isFinite(n) ? n : 5000));
}

function hasPublicMetric(v: { views?: number | null; likes?: number | null; comments?: number | null }): boolean {
  return v.views != null || v.likes != null || v.comments != null;
}

function summarizeAnalyticsRows(rows: Array<{
  views: number | null;
  subscribers: number | null;
  avg_view_duration_sec: number | null;
  retention_rate: number | null;
}>) {
  const rowsWithViews = rows.filter(row => (row.views ?? 0) > 0).length;
  const rowsWithSubscribers = rows.filter(row => (row.subscribers ?? 0) > 0).length;
  const rowsWithAvgDuration = rows.filter(row => (row.avg_view_duration_sec ?? 0) > 0).length;
  const rowsWithReasonableRetention = rows.filter(row => {
    const rate = row.retention_rate ?? 0;
    return rate > 0 && rate <= 100;
  }).length;
  return {
    daily_rows: rows.length,
    rows_with_views: rowsWithViews,
    rows_with_subscribers: rowsWithSubscribers,
    rows_with_avg_duration: rowsWithAvgDuration,
    rows_with_reasonable_retention: rowsWithReasonableRetention,
    has_usable_analytics: rowsWithViews > 0 || rowsWithSubscribers > 0 || rowsWithAvgDuration > 0 || rowsWithReasonableRetention > 0,
  };
}

async function syncVideoAnalytics(videoIdRef: number) {
  const video = YoutubeVideoModel.findById(videoIdRef);
  if (!video) throw new Error('video not found');
  if (!video.video_id) throw new Error('video has no YouTube video_id');
  if (!video.youtube_channel_id) throw new Error('video is not linked to a sync channel');
  const endDate = addDaysIso(todayIso(), -2);
  const rows = video.published_at <= endDate
    ? await fetchVideoDailyAnalytics(video.youtube_channel_id, video.video_id, video.published_at, endDate)
    : [];
  let cumulativeViews = 0;
  const written = [];
  for (const row of rows) {
    cumulativeViews += row.views || 0;
    written.push(YoutubeVideoModel.upsertMetric(video.id, {
      metric_date: row.date,
      source: 'youtube_api',
      source_detail: 'YouTube Analytics API daily history',
      views: cumulativeViews,
      avg_view_duration_sec: row.avg_view_duration_sec,
      retention_rate: row.retention_rate,
      subscribers: row.subscribers,
      likes: row.likes,
      comments: row.comments,
      shares: row.shares,
    }));
  }
  return { video, rows, written };
}

async function syncChannelAudienceSubscribers(channelId: number) {
  const period = youtubeStudioAudiencePeriod();
  const rows = await fetchChannelDailyAudience(channelId, period.startDate, period.endDate);
  const subscribers = rows.reduce((sum, row) => sum + (row.subscribers || 0), 0);
  const metric = YoutubeChannelModel.upsertMetric({
    channel_id_ref: channelId,
    period_start: period.startDate,
    period_end: period.endDate,
    source: 'youtube_analytics_api',
    source_detail: 'YouTube Studio Audience subscribers, last 28 days',
    subscribers,
  });
  return { ...period, rows, subscribers, metric };
}

router.get('/oauth/callback', async (req: Request, res: Response) => {
  try {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const channelId = Number(req.query.state);
    if (!code) {
      res.status(400).send('Missing OAuth code');
      return;
    }
    if (!Number.isInteger(channelId) || channelId <= 0 || !YoutubeChannelModel.findById(channelId)) {
      res.status(400).send('Missing or invalid OAuth channel state');
      return;
    }
    await exchangeYoutubeOAuthCode(code, channelId);
    res.send(`
      <!doctype html>
      <meta charset="utf-8">
      <title>YouTube Analytics connected</title>
      <body style="font-family: system-ui; background:#111; color:#eee; padding:32px">
        <h1>YouTube Analytics connected</h1>
        <p>Channel ${channelId} is connected. You can close this tab and return to Quest DataLens.</p>
      </body>
    `);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('YouTube oauth callback error', { message });
    res.status(500).send(`YouTube OAuth failed: ${message}`);
  }
});

router.use(requireAuth);

router.get('/oauth/status', (_req: Request, res: Response) => {
  try {
    res.json({
      ok: true,
      data: {
        configured: youtubeAnalyticsConfigured(),
        authorized_channel_ids: YoutubeOAuthModel.listAuthorizedChannelIds(),
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('YouTube oauth status error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/channels/:id/oauth/start', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0 || !YoutubeChannelModel.findById(id)) {
      res.status(404).json({ ok: false, error: 'channel not found' });
      return;
    }
    res.json({ ok: true, data: { url: buildYoutubeOAuthUrl(id) } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('YouTube oauth start error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/channels', (_req: Request, res: Response) => {
  try {
    const channels = YoutubeChannelModel.list();
    res.json({ ok: true, data: channels, total: channels.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List youtube channels error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/sync-runs', (req: Request, res: Response) => {
  try {
    const channelId = req.query.channelId ? Number(req.query.channelId) : undefined;
    if (channelId != null && (!Number.isInteger(channelId) || channelId <= 0)) {
      res.status(400).json({ ok: false, error: 'invalid channelId' });
      return;
    }
    const runs = YoutubeChannelModel.listRuns(channelId);
    res.json({ ok: true, data: runs, total: runs.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List youtube sync runs error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/channels', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const parsed = parseChannelBody(req.body ?? {}, req.user?.id);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const channel = YoutubeChannelModel.create(parsed.input);
    res.status(201).json({ ok: true, data: channel });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Create youtube channel error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.patch('/channels/:id', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    if (!YoutubeChannelModel.findById(id)) {
      res.status(404).json({ ok: false, error: 'channel not found' });
      return;
    }
    const parsed = parseChannelBody(req.body ?? {});
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const channel = YoutubeChannelModel.update(id, parsed.input);
    res.json({ ok: true, data: channel });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Update youtube channel error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.delete('/channels/:id', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const deleted = YoutubeChannelModel.delete(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'channel not found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Delete youtube channel error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/channels/:id/sync-videos', requireRole('operator'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  let runId: number | null = null;
  try {
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const channel = YoutubeChannelModel.findById(id);
    if (!channel) {
      res.status(404).json({ ok: false, error: 'channel not found' });
      return;
    }
    const limit = parseYoutubeSyncLimit(req.body?.limit);
    const run = YoutubeChannelModel.startRun(id, 'public_video_archive', req.user?.id);
    runId = run.id;

    let syncSource = 'public channel sync';
    let fetched;
    if (youtubeDataApiConfigured()) {
      try {
        const result = await fetchYoutubeDataApiVideos(channel.channel_id || channel.source_url, limit);
        fetched = result.videos;
        syncSource = 'YouTube Data API channel sync';
        YoutubeChannelModel.updateSyncIdentity(id, {
          display_name: result.channel.display_name,
          channel_id: result.channel.channel_id,
          handle: result.channel.handle,
        });
      } catch (apiErr) {
        logger.warn('YouTube Data API channel sync failed; falling back to public sync', {
          channelId: id,
          message: apiErr instanceof Error ? apiErr.message : String(apiErr),
        });
        fetched = await fetchYoutubePublicVideos(channel.source_url, limit);
      }
    } else {
      fetched = await fetchYoutubePublicVideos(channel.source_url, limit);
    }
    const imported = fetched.map(v => YoutubeVideoModel.upsertImported({
      product_id: channel.product_id,
      youtube_channel_id: channel.id,
      video_id: v.video_id,
      title: v.title,
      url: v.url,
      channel: v.channel || channel.display_name,
      video_type: channel.video_type,
      published_at: v.published_at,
      thumbnail_url: v.thumbnail_url,
      duration_seconds: v.duration_seconds,
      source_url: channel.source_url,
      metric_date: new Date().toISOString().slice(0, 10),
      source: 'public_estimate',
      source_detail: syncSource,
      views: v.views,
      likes: v.likes,
      comments: v.comments,
    }));
    const finished = YoutubeChannelModel.finishRun(run.id, {
      status: 'success',
      videos_seen: fetched.length,
      videos_imported: imported.length,
      metrics_written: fetched.filter(hasPublicMetric).length,
    });
    res.json({ ok: true, data: { channel: YoutubeChannelModel.findById(id), run: finished, videos: imported }, total: imported.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (runId) {
      try {
        YoutubeChannelModel.finishRun(runId, { status: 'error', error: message });
      } catch (finishErr) {
        logger.error('Finish youtube channel sync error failed', { message: finishErr instanceof Error ? finishErr.message : String(finishErr) });
      }
    }
    logger.error('Sync youtube channel videos error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/videos/:id/sync-analytics', requireRole('operator'), async (req: Request, res: Response) => {
  try {
    if (!youtubeAnalyticsConfigured()) {
      res.status(400).json({ ok: false, error: 'YouTube Analytics OAuth is not configured' });
      return;
    }
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const video = YoutubeVideoModel.findById(id);
    if (!video) {
      res.status(404).json({ ok: false, error: 'video not found' });
      return;
    }
    if (!video.youtube_channel_id || !youtubeAnalyticsAuthorized(video.youtube_channel_id)) {
      res.status(400).json({ ok: false, error: 'YouTube Analytics is not connected for this channel' });
      return;
    }
    const result = await syncVideoAnalytics(id);
    const quality = summarizeAnalyticsRows(result.rows);
    const warning = result.rows.length > 0 && !quality.has_usable_analytics
      ? 'YouTube Analytics returned rows, but all views, average duration, and retention values were zero.'
      : null;
    res.json({ ok: true, data: result.written, total: result.written.length, meta: { ...quality, warning } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Sync youtube video analytics error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/channels/:id/sync-analytics', requireRole('operator'), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  let runId: number | null = null;
  try {
    if (!youtubeAnalyticsConfigured()) {
      res.status(400).json({ ok: false, error: 'YouTube Analytics OAuth is not configured' });
      return;
    }
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const channel = YoutubeChannelModel.findById(id);
    if (!channel) {
      res.status(404).json({ ok: false, error: 'channel not found' });
      return;
    }
    if (!youtubeAnalyticsAuthorized(id)) {
      res.status(400).json({ ok: false, error: 'YouTube Analytics is not connected for this channel' });
      return;
    }
    const run = YoutubeChannelModel.startRun(id, 'youtube_analytics_api', req.user?.id);
    runId = run.id;
    const audience = await syncChannelAudienceSubscribers(id);
    const limit = parseYoutubeSyncLimit(req.body?.limit);
    const videos = YoutubeVideoModel.listAll().filter(v => Number(v.youtube_channel_id) === id && v.video_id).slice(0, limit);
    const synced = [];
    const failed = [];
    let metricsWritten = 0;
    let usableAnalyticsRows = 0;
    let rowsWithViews = 0;
    let rowsWithAvgDuration = 0;
    let rowsWithReasonableRetention = 0;
    for (const video of videos) {
      try {
        const result = await syncVideoAnalytics(video.id);
        const quality = summarizeAnalyticsRows(result.rows);
        metricsWritten += result.written.length;
        if (quality.has_usable_analytics) usableAnalyticsRows += quality.daily_rows;
        rowsWithViews += quality.rows_with_views;
        rowsWithAvgDuration += quality.rows_with_avg_duration;
        rowsWithReasonableRetention += quality.rows_with_reasonable_retention;
        synced.push({ id: video.id, title: video.title, rows: result.written.length, quality });
      } catch (err) {
        failed.push({ id: video.id, title: video.title, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const warning = synced.length && metricsWritten > 0 && usableAnalyticsRows === 0
      ? 'YouTube Analytics returned rows, but all views, average duration, and retention values were zero. Reconnect this channel with the owning Studio account or confirm the channel has Analytics access.'
      : null;
    const finished = YoutubeChannelModel.finishRun(run.id, {
      status: failed.length && !synced.length ? 'error' : 'success',
      videos_seen: videos.length,
      metrics_written: metricsWritten,
      error: failed.length ? `${failed.length} video(s) failed: ${failed[0].error}` : warning,
    });
    if (synced.length) YoutubeChannelModel.markAnalyticsSynced(id);
    res.json({
      ok: true,
      data: {
        run: finished,
        synced,
        failed,
        audience: {
          period_start: audience.startDate,
          period_end: audience.endDate,
          subscribers: audience.subscribers,
          daily_rows: audience.rows.length,
        },
        quality: {
          metrics_written: metricsWritten,
          usable_analytics_rows: usableAnalyticsRows,
          rows_with_views: rowsWithViews,
          rows_with_avg_duration: rowsWithAvgDuration,
          rows_with_reasonable_retention: rowsWithReasonableRetention,
          warning,
        },
      },
      total: synced.length,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (runId) {
      try {
        YoutubeChannelModel.finishRun(runId, { status: 'error', error: message });
      } catch (finishErr) {
        logger.error('Finish youtube analytics sync run failed', { message: finishErr instanceof Error ? finishErr.message : String(finishErr) });
      }
    }
    logger.error('Sync youtube channel analytics error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/videos', (req: Request, res: Response) => {
  try {
    const productId = req.query.productId as string | undefined;
    const startDate = typeof req.query.startDate === 'string' && isIsoDate(req.query.startDate) ? req.query.startDate : null;
    const endDate = typeof req.query.endDate === 'string' && isIsoDate(req.query.endDate) ? req.query.endDate : null;
    const listOptions = { subscriberStartDate: startDate, subscriberEndDate: endDate };
    if (!productId) {
      const videos = YoutubeVideoModel.listAll(listOptions);
      res.json({ ok: true, data: videos, total: videos.length });
      return;
    }
    if (!ProductModel.findById(productId)) {
      res.status(404).json({ ok: false, error: 'product not found' });
      return;
    }
    const videos = YoutubeVideoModel.listByProduct(productId, listOptions);
    res.json({ ok: true, data: videos, total: videos.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List youtube videos error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/videos/:id/metrics', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    if (!YoutubeVideoModel.findById(id)) {
      res.status(404).json({ ok: false, error: 'video not found' });
      return;
    }
    const metrics = YoutubeVideoModel.listMetrics(id);
    res.json({ ok: true, data: metrics, total: metrics.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List youtube metrics error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/videos/:id/metrics', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    if (!YoutubeVideoModel.findById(id)) {
      res.status(404).json({ ok: false, error: 'video not found' });
      return;
    }
    const parsed = parseMetricBody(req.body ?? {});
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const metric = YoutubeVideoModel.upsertMetric(id, parsed.input);
    res.status(201).json({ ok: true, data: metric });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Create youtube metric error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/videos/:id/studio-csv', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    if (!YoutubeVideoModel.findById(id)) {
      res.status(404).json({ ok: false, error: 'video not found' });
      return;
    }

    const dailyCsv = typeof req.body?.daily_csv === 'string' ? req.body.daily_csv.trim() : '';
    const summaryCsv = typeof req.body?.summary_csv === 'string' ? req.body.summary_csv.trim() : '';
    if (!dailyCsv) {
      res.status(400).json({ ok: false, error: 'daily_csv required' });
      return;
    }

    const dailyRows = csvObjects(dailyCsv)
      .map(row => ({
        date: row['日期'] || row['Date'] || row['date'],
        views: parseNumberText(row['观看次数'] || row['Views'] || row['views']),
      }))
      .filter(row => isIsoDate(row.date) && row.views != null)
      .sort((a, b) => a.date.localeCompare(b.date));

    if (!dailyRows.length) {
      res.status(400).json({ ok: false, error: 'no date/views rows found in daily_csv' });
      return;
    }

    const summary = csvObjects(summaryCsv)[0] || {};
    const totalImpressions = parseNumberText(summary['展示次数'] || summary['Impressions']);
    const ctr = parseNumberText(summary['展示点击率 (%)'] || summary['Impressions click-through rate (%)'] || summary['CTR']);
    const watchHours = parseNumberText(summary['观看时长（小时）'] || summary['Watch time (hours)']);
    const totalViews = parseNumberText(summary['观看次数'] || summary['Views']);
    const subscribers = parseNumberText(
      summary['新增订阅者'] ||
      summary['订阅者'] ||
      summary['Subscribers gained'] ||
      summary['Subscribers'],
    );
    const avgViewDurationSec = watchHours != null && totalViews && totalViews > 0
      ? (watchHours * 3600) / totalViews
      : null;

    let cumulativeViews = 0;
    const imported = dailyRows.map((row, index) => {
      cumulativeViews += row.views || 0;
      const isLast = index === dailyRows.length - 1;
      return YoutubeVideoModel.upsertMetric(id, {
        metric_date: row.date,
        source: 'studio_csv',
        source_detail: 'YouTube Studio CSV import; views are cumulative within imported date range',
        views: cumulativeViews,
        impressions: isLast ? totalImpressions : null,
        ctr: isLast ? ctr : null,
        avg_view_duration_sec: isLast ? avgViewDurationSec : null,
        subscribers: isLast ? subscribers : null,
      });
    });

    res.status(201).json({
      ok: true,
      data: imported,
      total: imported.length,
      meta: {
        date_start: dailyRows[0].date,
        date_end: dailyRows[dailyRows.length - 1].date,
        imported_daily_views: cumulativeViews,
        summary_views: totalViews,
        summary_subscribers: subscribers,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Import youtube studio csv error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/videos/:id/refresh', requireRole('operator'), async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'invalid id' });
      return;
    }
    const existing = YoutubeVideoModel.findById(id);
    if (!existing) {
      res.status(404).json({ ok: false, error: 'video not found' });
      return;
    }
    const source = existing.url || existing.video_id || existing.source_url;
    if (!source) {
      res.status(400).json({ ok: false, error: 'video has no URL or video_id to refresh' });
      return;
    }
    const fetched = await fetchYoutubeVideo(source);
    const metric = YoutubeVideoModel.upsertMetric(id, {
      metric_date: new Date().toISOString().slice(0, 10),
      source: 'public_estimate',
      source_detail: 'YouTube public page',
      views: fetched.views,
    });
    res.json({ ok: true, data: { video: fetched, metric } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Refresh youtube video error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.get('/videos/by-product', (req: Request, res: Response) => {
  try {
    const productId = req.query.productId as string | undefined;
    const startDate = typeof req.query.startDate === 'string' && isIsoDate(req.query.startDate) ? req.query.startDate : null;
    const endDate = typeof req.query.endDate === 'string' && isIsoDate(req.query.endDate) ? req.query.endDate : null;
    const listOptions = { subscriberStartDate: startDate, subscriberEndDate: endDate };
    if (!productId) {
      res.status(400).json({ ok: false, error: 'productId required' });
      return;
    }
    if (!ProductModel.findById(productId)) {
      res.status(404).json({ ok: false, error: 'product not found' });
      return;
    }
    const videos = YoutubeVideoModel.listByProduct(productId, listOptions);
    res.json({ ok: true, data: videos, total: videos.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List youtube videos error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/videos', requireRole('operator'), (req: Request, res: Response) => {
  try {
    const parsed = parseBody(req.body ?? {}, req.user?.id);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const video = YoutubeVideoModel.create(parsed.input);
    res.status(201).json({ ok: true, data: video });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Create youtube video error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/import', requireRole('operator'), async (req: Request, res: Response) => {
  try {
    const product_id = typeof req.body?.product_id === 'string' && req.body.product_id.trim() ? req.body.product_id.trim() : null;
    const source_url = typeof req.body?.source_url === 'string' ? req.body.source_url.trim() : '';
    const video_type = typeof req.body?.video_type === 'string' && req.body.video_type.trim() ? req.body.video_type.trim() : 'promo';
    const limit = parseYoutubeSyncLimit(req.body?.limit);

    if (product_id && !ProductModel.findById(product_id)) {
      res.status(404).json({ ok: false, error: 'product not found' });
      return;
    }
    if (!source_url) {
      res.status(400).json({ ok: false, error: 'source_url required' });
      return;
    }

    const fetched = await fetchYoutubePublicVideos(source_url, limit);
    const imported = fetched.map(v => YoutubeVideoModel.upsertImported({
      product_id,
      video_id: v.video_id,
      title: v.title,
      url: v.url,
      channel: v.channel,
      video_type,
      published_at: v.published_at,
      thumbnail_url: v.thumbnail_url,
      duration_seconds: v.duration_seconds,
      source_url,
      metric_date: new Date().toISOString().slice(0, 10),
      source: 'public_estimate',
      source_detail: 'YouTube public import',
      views: v.views,
      likes: v.likes,
      comments: v.comments,
    }));
    res.json({ ok: true, data: imported, total: imported.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Import youtube videos error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/refresh', requireRole('operator'), async (req: Request, res: Response) => {
  try {
    const productId = typeof req.body?.product_id === 'string' && req.body.product_id.trim()
      ? req.body.product_id.trim()
      : null;
    const videos = productId ? YoutubeVideoModel.listByProduct(productId) : YoutubeVideoModel.listAll();
    const refreshed = [];
    const failed = [];
    for (const v of videos) {
      const source = v.url || v.video_id || v.source_url;
      if (!source) {
        failed.push({ id: v.id, title: v.title, error: 'missing URL/video_id' });
        continue;
      }
      try {
        const fetched = await fetchYoutubeVideo(source);
        const metric = YoutubeVideoModel.upsertMetric(v.id, {
          metric_date: new Date().toISOString().slice(0, 10),
          source: 'public_estimate',
          source_detail: 'YouTube public refresh',
          views: fetched.views,
        });
        refreshed.push({ id: v.id, title: v.title, metric });
      } catch (err) {
        failed.push({ id: v.id, title: v.title, error: err instanceof Error ? err.message : String(err) });
      }
    }
    res.json({ ok: true, data: { refreshed, failed }, total: refreshed.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Refresh youtube videos error', { message });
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
    const deleted = YoutubeVideoModel.delete(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'video not found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Delete youtube video error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

export default router;
