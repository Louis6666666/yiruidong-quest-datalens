import { getDb } from '@config/database';

export interface TiktokVideo {
  id: number;
  product_id: string | null;
  tiktok_account_id: number | null;
  video_id: string | null;
  title: string;
  url: string | null;
  account: string | null;
  published_at: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  source_url: string | null;
  note: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  metric_date?: string | null;
  source?: string | null;
  source_detail?: string | null;
  views?: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
  subscribers?: number | null;
  avg_view_duration_sec?: number | null;
  retention_rate?: number | null;
  active_count?: number | null;
  active_rate?: number | null;
  completion_3s_rate?: number | null;
  apv?: number | null;
  metrics_count?: number | null;
}

export interface TiktokVideoInput {
  product_id?: string | null;
  tiktok_account_id?: number | null;
  video_id?: string | null;
  title: string;
  url?: string | null;
  account?: string | null;
  published_at: string;
  thumbnail_url?: string | null;
  duration_seconds?: number | null;
  source_url?: string | null;
  note?: string | null;
  created_by?: number | null;
  metric_date?: string | null;
  source?: string | null;
  source_detail?: string | null;
  views?: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
  subscribers?: number | null;
  avg_view_duration_sec?: number | null;
  retention_rate?: number | null;
  active_count?: number | null;
  active_rate?: number | null;
  completion_3s_rate?: number | null;
  apv?: number | null;
}

function normalizeNumber(v: number | null | undefined): number | null {
  return v == null || !Number.isFinite(Number(v)) ? null : Number(v);
}

export const TiktokVideoModel = {
  listAll(): TiktokVideo[] {
    return getDb().prepare(`
      SELECT v.*,
             latest.metric_date,
             latest.source,
             latest.source_detail,
             latest.views,
             latest.likes,
             latest.comments,
             latest.shares,
             latest.subscribers,
             latest.avg_view_duration_sec,
             latest.retention_rate,
             latest.active_count,
             latest.active_rate,
             latest.completion_3s_rate,
             latest.apv,
             COALESCE(mc.metrics_count, 0) AS metrics_count
      FROM tiktok_videos v
      LEFT JOIN tiktok_video_metrics latest
        ON latest.id = (
          SELECT id FROM tiktok_video_metrics
          WHERE video_id_ref = v.id
          ORDER BY metric_date DESC,
                   CASE
                     WHEN source = 'manual' THEN 100
                     WHEN source = 'tiktok_studio' THEN 95
                     WHEN source = 'public_estimate' THEN 80
                     ELSE 50
                   END DESC,
                   updated_at DESC,
                   id DESC
          LIMIT 1
        )
      LEFT JOIN (
        SELECT video_id_ref, COUNT(*) AS metrics_count
        FROM tiktok_video_metrics
        GROUP BY video_id_ref
      ) mc ON mc.video_id_ref = v.id
      ORDER BY v.published_at DESC, v.id DESC
    `).all() as TiktokVideo[];
  },

  listByProduct(productId: string): TiktokVideo[] {
    return getDb().prepare(`
      SELECT v.*,
             latest.metric_date,
             latest.source,
             latest.source_detail,
             latest.views,
             latest.likes,
             latest.comments,
             latest.shares,
             latest.subscribers,
             latest.avg_view_duration_sec,
             latest.retention_rate,
             latest.active_count,
             latest.active_rate,
             latest.completion_3s_rate,
             latest.apv,
             COALESCE(mc.metrics_count, 0) AS metrics_count
      FROM tiktok_videos v
      LEFT JOIN tiktok_video_metrics latest
        ON latest.id = (
          SELECT id FROM tiktok_video_metrics
          WHERE video_id_ref = v.id
          ORDER BY metric_date DESC,
                   CASE
                     WHEN source = 'manual' THEN 100
                     WHEN source = 'tiktok_display_api' THEN 90
                     WHEN source = 'tiktok_business_api' THEN 95
                     WHEN source = 'tiktok_studio' THEN 95
                     WHEN source = 'public_estimate' THEN 80
                     ELSE 50
                   END DESC,
                   updated_at DESC,
                   id DESC
          LIMIT 1
        )
      LEFT JOIN (
        SELECT video_id_ref, COUNT(*) AS metrics_count
        FROM tiktok_video_metrics
        GROUP BY video_id_ref
      ) mc ON mc.video_id_ref = v.id
      WHERE v.product_id = ?
      ORDER BY v.published_at DESC, v.id DESC
    `).all(productId) as TiktokVideo[];
  },

  findById(id: number): TiktokVideo | null {
    return getDb().prepare('SELECT * FROM tiktok_videos WHERE id = ?').get(id) as TiktokVideo | undefined ?? null;
  },

  upsert(input: TiktokVideoInput): TiktokVideo {
    const db = getDb();
    const existing = input.video_id
      ? db.prepare('SELECT id FROM tiktok_videos WHERE video_id = ?').get(input.video_id) as { id: number } | undefined
      : undefined;

    const id = existing?.id ?? db.prepare(`
      INSERT INTO tiktok_videos
        (product_id, tiktok_account_id, video_id, title, url, account, published_at, thumbnail_url, duration_seconds, source_url, note, created_by)
      VALUES
        (@product_id, @tiktok_account_id, @video_id, @title, @url, @account, @published_at, @thumbnail_url, @duration_seconds, @source_url, @note, @created_by)
    `).run({
      product_id: input.product_id ?? null,
      tiktok_account_id: normalizeNumber(input.tiktok_account_id),
      video_id: input.video_id ?? null,
      title: input.title,
      url: input.url ?? null,
      account: input.account ?? null,
      published_at: input.published_at,
      thumbnail_url: input.thumbnail_url ?? null,
      duration_seconds: normalizeNumber(input.duration_seconds),
      source_url: input.source_url ?? input.url ?? null,
      note: input.note ?? null,
      created_by: input.created_by ?? null,
    }).lastInsertRowid as number;

    if (existing) {
      db.prepare(`
        UPDATE tiktok_videos
        SET product_id=@product_id,
            tiktok_account_id=COALESCE(@tiktok_account_id, tiktok_account_id),
            title=@title,
            url=@url,
            account=@account,
            published_at=@published_at,
            thumbnail_url=@thumbnail_url,
            duration_seconds=@duration_seconds,
            source_url=@source_url,
            note=COALESCE(@note, note),
            updated_at=datetime('now')
        WHERE id=@id
      `).run({
        id,
        product_id: input.product_id ?? null,
        tiktok_account_id: normalizeNumber(input.tiktok_account_id),
        title: input.title,
        url: input.url ?? null,
        account: input.account ?? null,
        published_at: input.published_at,
        thumbnail_url: input.thumbnail_url ?? null,
        duration_seconds: normalizeNumber(input.duration_seconds),
        source_url: input.source_url ?? input.url ?? null,
        note: input.note ?? null,
      });
    }

    if (
      input.metric_date || input.views != null || input.likes != null || input.comments != null ||
      input.shares != null || input.subscribers != null || input.retention_rate != null ||
      input.avg_view_duration_sec != null || input.active_count != null || input.active_rate != null ||
      input.completion_3s_rate != null || input.apv != null
    ) {
      this.upsertMetric(id, input);
    }

    return this.findById(id) as TiktokVideo;
  },

  upsertMetric(videoId: number, input: TiktokVideoInput): void {
    getDb().prepare(`
      INSERT INTO tiktok_video_metrics
        (video_id_ref, metric_date, source, source_detail, views, likes, comments, shares, subscribers, avg_view_duration_sec, retention_rate,
         active_count, active_rate, completion_3s_rate, apv)
      VALUES
        (@video_id_ref, @metric_date, @source, @source_detail, @views, @likes, @comments, @shares, @subscribers, @avg_view_duration_sec, @retention_rate,
         @active_count, @active_rate, @completion_3s_rate, @apv)
      ON CONFLICT(video_id_ref, metric_date, source) DO UPDATE SET
        source_detail=excluded.source_detail,
        views=excluded.views,
        likes=excluded.likes,
        comments=excluded.comments,
        shares=excluded.shares,
        subscribers=excluded.subscribers,
        avg_view_duration_sec=excluded.avg_view_duration_sec,
        retention_rate=excluded.retention_rate,
        active_count=excluded.active_count,
        active_rate=excluded.active_rate,
        completion_3s_rate=excluded.completion_3s_rate,
        apv=excluded.apv,
        updated_at=datetime('now')
    `).run({
      video_id_ref: videoId,
      metric_date: input.metric_date || new Date().toISOString().slice(0, 10),
      source: input.source || 'manual',
      source_detail: input.source_detail ?? null,
      views: normalizeNumber(input.views),
      likes: normalizeNumber(input.likes),
      comments: normalizeNumber(input.comments),
      shares: normalizeNumber(input.shares),
      subscribers: normalizeNumber(input.subscribers),
      avg_view_duration_sec: normalizeNumber(input.avg_view_duration_sec),
      retention_rate: normalizeNumber(input.retention_rate),
      active_count: normalizeNumber(input.active_count),
      active_rate: normalizeNumber(input.active_rate),
      completion_3s_rate: normalizeNumber(input.completion_3s_rate),
      apv: normalizeNumber(input.apv),
    });
  },

  delete(id: number): boolean {
    const info = getDb().prepare('DELETE FROM tiktok_videos WHERE id = ?').run(id);
    return info.changes > 0;
  },
};
