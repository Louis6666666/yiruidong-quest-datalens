import { getDb } from '@config/database';

export type YoutubeSyncStatus = 'idle' | 'running' | 'success' | 'error';
export type YoutubeSyncType = 'public_video_archive' | 'youtube_data_api' | 'youtube_analytics_api' | 'studio_scrape';

export interface YoutubeChannel {
  id: number;
  product_id: string | null;
  display_name: string;
  source_url: string;
  channel_id: string | null;
  handle: string | null;
  video_type: string;
  sync_enabled: number;
  sync_status: YoutubeSyncStatus;
  last_video_sync_at: string | null;
  last_analytics_sync_at: string | null;
  last_studio_sync_at: string | null;
  next_sync_at: string | null;
  last_error: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  video_count?: number;
  latest_video_at?: string | null;
  total_views?: number | null;
  analytics_authorized?: number;
}

export interface YoutubeChannelInput {
  product_id?: string | null;
  display_name: string;
  source_url: string;
  channel_id?: string | null;
  handle?: string | null;
  video_type?: string | null;
  sync_enabled?: boolean | number | null;
  next_sync_at?: string | null;
  created_by?: number | null;
}

export interface YoutubeSyncRun {
  id: number;
  channel_id: number | null;
  sync_type: YoutubeSyncType;
  status: YoutubeSyncStatus;
  started_at: string;
  finished_at: string | null;
  videos_seen: number;
  videos_imported: number;
  metrics_written: number;
  error: string | null;
  created_by: number | null;
}

export interface YoutubeChannelMetric {
  id: number;
  channel_id_ref: number;
  period_start: string;
  period_end: string;
  source: string;
  source_detail: string | null;
  subscribers: number | null;
  created_at: string;
  updated_at: string;
}

function normalizeEnabled(v: boolean | number | null | undefined): number {
  if (v == null) return 1;
  return v === false || v === 0 ? 0 : 1;
}

export const YoutubeChannelModel = {
  list(): YoutubeChannel[] {
    return getDb().prepare(`
      SELECT c.*,
             COUNT(v.id) AS video_count,
             MAX(v.published_at) AS latest_video_at,
             SUM(COALESCE(latest.views, 0)) AS total_views,
             CASE WHEN tok.refresh_token IS NOT NULL THEN 1 ELSE 0 END AS analytics_authorized
      FROM youtube_channels c
      LEFT JOIN youtube_videos v ON v.youtube_channel_id = c.id
      LEFT JOIN youtube_oauth_tokens tok ON tok.channel_id = c.id
      LEFT JOIN youtube_video_metrics latest
        ON latest.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
          ORDER BY metric_date DESC,
                   CASE
                     WHEN source = 'manual_override' THEN 100
                     WHEN julianday('now') - julianday(metric_date) <= 3 AND source IN ('studio_csv', 'studio_scrape') THEN 95
                     WHEN source = 'public_estimate' THEN 96
                     WHEN julianday('now') - julianday(metric_date) <= 3 AND source = 'youtube_api' THEN 75
                     WHEN julianday('now') - julianday(metric_date) > 3 AND source = 'youtube_api' THEN 95
                     WHEN julianday('now') - julianday(metric_date) > 3 AND source IN ('studio_csv', 'studio_scrape') THEN 85
                     ELSE 50
                   END DESC,
                   updated_at DESC,
                   id DESC
          LIMIT 1
        )
      GROUP BY c.id
      ORDER BY c.created_at ASC, c.id ASC
    `).all() as YoutubeChannel[];
  },

  findById(id: number): YoutubeChannel | null {
    return getDb().prepare('SELECT * FROM youtube_channels WHERE id = ?').get(id) as YoutubeChannel | undefined ?? null;
  },

  create(input: YoutubeChannelInput): YoutubeChannel {
    const info = getDb().prepare(`
      INSERT INTO youtube_channels
        (product_id, display_name, source_url, channel_id, handle, video_type, sync_enabled, next_sync_at, created_by)
      VALUES
        (@product_id, @display_name, @source_url, @channel_id, @handle, @video_type, @sync_enabled, @next_sync_at, @created_by)
      ON CONFLICT(source_url) DO UPDATE SET
        product_id=excluded.product_id,
        display_name=excluded.display_name,
        channel_id=excluded.channel_id,
        handle=excluded.handle,
        video_type=excluded.video_type,
        sync_enabled=excluded.sync_enabled,
        next_sync_at=excluded.next_sync_at,
        updated_at=datetime('now')
    `).run({
      product_id: input.product_id ?? null,
      display_name: input.display_name,
      source_url: input.source_url,
      channel_id: input.channel_id ?? null,
      handle: input.handle ?? null,
      video_type: input.video_type || 'promo',
      sync_enabled: normalizeEnabled(input.sync_enabled),
      next_sync_at: input.next_sync_at ?? null,
      created_by: input.created_by ?? null,
    });
    void info;
    const id = (getDb().prepare('SELECT id FROM youtube_channels WHERE source_url = ?').get(input.source_url) as { id: number }).id;
    const created = this.findById(id);
    if (!created) throw new Error('youtube channel create returned no row');
    return created;
  },

  update(id: number, input: Omit<YoutubeChannelInput, 'created_by'>): YoutubeChannel | null {
    getDb().prepare(`
      UPDATE youtube_channels
      SET product_id=@product_id,
          display_name=@display_name,
          source_url=@source_url,
          channel_id=@channel_id,
          handle=@handle,
          video_type=@video_type,
          sync_enabled=@sync_enabled,
          next_sync_at=@next_sync_at,
          updated_at=datetime('now')
      WHERE id=@id
    `).run({
      id,
      product_id: input.product_id ?? null,
      display_name: input.display_name,
      source_url: input.source_url,
      channel_id: input.channel_id ?? null,
      handle: input.handle ?? null,
      video_type: input.video_type || 'promo',
      sync_enabled: normalizeEnabled(input.sync_enabled),
      next_sync_at: input.next_sync_at ?? null,
    });
    return this.findById(id);
  },

  updateSyncIdentity(id: number, input: { display_name?: string | null; channel_id?: string | null; handle?: string | null }): YoutubeChannel | null {
    getDb().prepare(`
      UPDATE youtube_channels
      SET display_name=COALESCE(@display_name, display_name),
          channel_id=COALESCE(@channel_id, channel_id),
          handle=COALESCE(@handle, handle),
          updated_at=datetime('now')
      WHERE id=@id
    `).run({
      id,
      display_name: input.display_name ?? null,
      channel_id: input.channel_id ?? null,
      handle: input.handle ?? null,
    });
    return this.findById(id);
  },

  markAnalyticsSynced(id: number): YoutubeChannel | null {
    getDb().prepare(`
      UPDATE youtube_channels
      SET last_analytics_sync_at=datetime('now'),
          updated_at=datetime('now')
      WHERE id=?
    `).run(id);
    return this.findById(id);
  },

  upsertMetric(input: {
    channel_id_ref: number;
    period_start: string;
    period_end: string;
    source?: string | null;
    source_detail?: string | null;
    subscribers?: number | null;
  }): YoutubeChannelMetric {
    const source = input.source || 'youtube_analytics_api';
    getDb().prepare(`
      INSERT INTO youtube_channel_metrics
        (channel_id_ref, period_start, period_end, source, source_detail, subscribers)
      VALUES
        (@channel_id_ref, @period_start, @period_end, @source, @source_detail, @subscribers)
      ON CONFLICT(channel_id_ref, period_start, period_end, source) DO UPDATE SET
        source_detail=excluded.source_detail,
        subscribers=excluded.subscribers,
        updated_at=datetime('now')
    `).run({
      channel_id_ref: input.channel_id_ref,
      period_start: input.period_start,
      period_end: input.period_end,
      source,
      source_detail: input.source_detail ?? null,
      subscribers: input.subscribers == null || !Number.isFinite(Number(input.subscribers)) ? null : Number(input.subscribers),
    });
    return getDb().prepare(`
      SELECT *
      FROM youtube_channel_metrics
      WHERE channel_id_ref = ? AND period_start = ? AND period_end = ? AND source = ?
    `).get(input.channel_id_ref, input.period_start, input.period_end, source) as YoutubeChannelMetric;
  },

  delete(id: number): boolean {
    const info = getDb().prepare('DELETE FROM youtube_channels WHERE id = ?').run(id);
    return info.changes > 0;
  },

  startRun(channelId: number, syncType: YoutubeSyncType, createdBy?: number | null): YoutubeSyncRun {
    const db = getDb();
    const info = db.prepare(`
      INSERT INTO youtube_sync_runs (channel_id, sync_type, status, created_by)
      VALUES (?, ?, 'running', ?)
    `).run(channelId, syncType, createdBy ?? null);
    db.prepare(`
      UPDATE youtube_channels
      SET sync_status='running', last_error=NULL, updated_at=datetime('now')
      WHERE id=?
    `).run(channelId);
    return db.prepare('SELECT * FROM youtube_sync_runs WHERE id = ?').get(info.lastInsertRowid) as YoutubeSyncRun;
  },

  finishRun(runId: number, input: {
    status: YoutubeSyncStatus;
    videos_seen?: number;
    videos_imported?: number;
    metrics_written?: number;
    error?: string | null;
  }): YoutubeSyncRun {
    const db = getDb();
    const run = db.prepare('SELECT * FROM youtube_sync_runs WHERE id = ?').get(runId) as YoutubeSyncRun | undefined;
    if (!run) throw new Error('youtube sync run not found');
    db.prepare(`
      UPDATE youtube_sync_runs
      SET status=@status,
          finished_at=datetime('now'),
          videos_seen=@videos_seen,
          videos_imported=@videos_imported,
          metrics_written=@metrics_written,
          error=@error
      WHERE id=@id
    `).run({
      id: runId,
      status: input.status,
      videos_seen: input.videos_seen ?? 0,
      videos_imported: input.videos_imported ?? 0,
      metrics_written: input.metrics_written ?? 0,
      error: input.error ?? null,
    });
    db.prepare(`
      UPDATE youtube_channels
      SET sync_status=@status,
          last_video_sync_at=CASE WHEN @status = 'success' AND @sync_type = 'public_video_archive' THEN datetime('now') ELSE last_video_sync_at END,
          next_sync_at=CASE WHEN @status = 'success' THEN datetime('now', '+1 day') ELSE next_sync_at END,
          last_error=@error,
          updated_at=datetime('now')
      WHERE id=@channel_id
    `).run({
      channel_id: run.channel_id,
      sync_type: run.sync_type,
      status: input.status,
      error: input.error ?? null,
    });
    return db.prepare('SELECT * FROM youtube_sync_runs WHERE id = ?').get(runId) as YoutubeSyncRun;
  },

  listRuns(channelId?: number): YoutubeSyncRun[] {
    if (channelId) {
      return getDb().prepare(`
        SELECT * FROM youtube_sync_runs
        WHERE channel_id = ?
        ORDER BY started_at DESC, id DESC
        LIMIT 50
      `).all(channelId) as YoutubeSyncRun[];
    }
    return getDb().prepare(`
      SELECT * FROM youtube_sync_runs
      ORDER BY started_at DESC, id DESC
      LIMIT 50
    `).all() as YoutubeSyncRun[];
  },
};
