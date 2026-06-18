import { getDb } from '@config/database';

export interface YoutubeVideo {
  id: number;
  product_id: string | null;
  video_id: string | null;
  title: string;
  url: string | null;
  channel: string | null;
  video_type: string;
  published_at: string;
  note: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  source_url: string | null;
  youtube_channel_id: number | null;
  metric_date?: string | null;
  source?: string | null;
  source_detail?: string | null;
  views?: number | null;
  impressions?: number | null;
  ctr?: number | null;
  avg_view_duration_sec?: number | null;
  retention_rate?: number | null;
  subscribers?: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
  product_name?: string | null;
  metrics_count?: number | null;
  subscriber_metrics_count?: number | null;
}

export interface YoutubeVideoInput {
  product_id?: string | null;
  video_id?: string | null;
  title: string;
  url?: string | null;
  channel?: string | null;
  video_type?: string | null;
  published_at: string;
  note?: string | null;
  created_by?: number | null;
  thumbnail_url?: string | null;
  duration_seconds?: number | null;
  source_url?: string | null;
  youtube_channel_id?: number | null;
  metric_date?: string | null;
  source?: string | null;
  source_detail?: string | null;
  views?: number | null;
  impressions?: number | null;
  ctr?: number | null;
  avg_view_duration_sec?: number | null;
  retention_rate?: number | null;
  subscribers?: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
}

export interface YoutubeMetricInput {
  metric_date: string;
  source?: string | null;
  source_detail?: string | null;
  views?: number | null;
  impressions?: number | null;
  ctr?: number | null;
  avg_view_duration_sec?: number | null;
  retention_rate?: number | null;
  subscribers?: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
}

export interface YoutubeMetric extends YoutubeMetricInput {
  id: number;
  video_id_ref: number;
  created_at: string;
  updated_at: string;
}

export interface YoutubeVideoListOptions {
  subscriberStartDate?: string | null;
  subscriberEndDate?: string | null;
}

function normalizeNumber(v: number | null | undefined): number | null {
  return v == null || !Number.isFinite(Number(v)) ? null : Number(v);
}

export const YoutubeVideoModel = {
  listAll(options: YoutubeVideoListOptions = {}): YoutubeVideo[] {
    return getDb().prepare(`
      SELECT v.*,
             p.name AS product_name,
             latest.metric_date,
             latest.source,
             latest.source_detail,
             latest.views,
             latest.impressions,
             latest.ctr,
             avg_duration.avg_view_duration_sec,
             retention.retention_rate AS retention_rate,
             COALESCE(studio_lifetime.subscribers,
               CASE
                 WHEN @subscriber_start_date IS NOT NULL OR @subscriber_end_date IS NOT NULL
                   THEN subscriber_total.subscribers
                 ELSE COALESCE(subscriber_total.subscribers, subscriber_metric.subscribers)
               END
             ) AS subscribers,
             latest.likes,
             latest.comments,
             latest.shares,
             COALESCE(mc.metrics_count, 0) AS metrics_count,
             COALESCE(subscriber_total.subscriber_metrics_count, 0) AS subscriber_metrics_count
      FROM youtube_videos v
      LEFT JOIN products p ON p.id = v.product_id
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
      LEFT JOIN youtube_video_metrics retention
        ON retention.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
            AND retention_rate IS NOT NULL
            AND retention_rate > 0
            AND retention_rate <= 100
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      LEFT JOIN youtube_video_metrics avg_duration
        ON avg_duration.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
            AND avg_view_duration_sec IS NOT NULL
            AND avg_view_duration_sec > 0
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      LEFT JOIN youtube_video_metrics subscriber_metric
        ON subscriber_metric.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
            AND subscribers IS NOT NULL
            AND (
              source <> 'youtube_api'
              OR COALESCE(views, 0) > 0
              OR COALESCE(likes, 0) > 0
              OR COALESCE(comments, 0) > 0
              OR COALESCE(shares, 0) > 0
              OR COALESCE(avg_view_duration_sec, 0) > 0
              OR COALESCE(retention_rate, 0) > 0
              OR COALESCE(subscribers, 0) <> 0
            )
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      LEFT JOIN youtube_video_metrics studio_lifetime
        ON studio_lifetime.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
            AND source = 'studio_lifetime'
            AND subscribers IS NOT NULL
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      LEFT JOIN (
        SELECT video_id_ref, SUM(subscribers) AS subscribers, COUNT(*) AS subscriber_metrics_count
        FROM youtube_video_metrics
        WHERE source = 'youtube_api'
          AND subscribers IS NOT NULL
          AND (
            COALESCE(views, 0) > 0
            OR COALESCE(likes, 0) > 0
            OR COALESCE(comments, 0) > 0
            OR COALESCE(shares, 0) > 0
            OR COALESCE(avg_view_duration_sec, 0) > 0
            OR COALESCE(retention_rate, 0) > 0
            OR COALESCE(subscribers, 0) <> 0
          )
          AND (@subscriber_start_date IS NULL OR metric_date >= @subscriber_start_date)
          AND (@subscriber_end_date IS NULL OR metric_date <= @subscriber_end_date)
        GROUP BY video_id_ref
      ) subscriber_total ON subscriber_total.video_id_ref = v.id
      LEFT JOIN (
        SELECT video_id_ref, COUNT(*) AS metrics_count
        FROM youtube_video_metrics
        GROUP BY video_id_ref
      ) mc ON mc.video_id_ref = v.id
      ORDER BY v.published_at DESC, v.id DESC
    `).all({
      subscriber_start_date: options.subscriberStartDate ?? null,
      subscriber_end_date: options.subscriberEndDate ?? null,
    }) as YoutubeVideo[];
  },

  listByProduct(productId: string, options: YoutubeVideoListOptions = {}): YoutubeVideo[] {
    return getDb().prepare(`
      SELECT v.*,
             p.name AS product_name,
             m.metric_date,
             m.source,
             m.source_detail,
             m.views,
             m.impressions,
             m.ctr,
             avg_duration.avg_view_duration_sec,
             retention.retention_rate AS retention_rate,
             COALESCE(studio_lifetime.subscribers,
               CASE
                 WHEN @subscriber_start_date IS NOT NULL OR @subscriber_end_date IS NOT NULL
                   THEN subscriber_total.subscribers
                 ELSE COALESCE(subscriber_total.subscribers, subscriber_metric.subscribers)
               END
             ) AS subscribers,
             m.likes,
             m.comments,
             m.shares,
             COALESCE(mc.metrics_count, 0) AS metrics_count,
             COALESCE(subscriber_total.subscriber_metrics_count, 0) AS subscriber_metrics_count
      FROM youtube_videos v
      LEFT JOIN products p ON p.id = v.product_id
      LEFT JOIN youtube_video_metrics m
        ON m.id = (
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
      LEFT JOIN youtube_video_metrics retention
        ON retention.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
            AND retention_rate IS NOT NULL
            AND retention_rate > 0
            AND retention_rate <= 100
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      LEFT JOIN youtube_video_metrics avg_duration
        ON avg_duration.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
            AND avg_view_duration_sec IS NOT NULL
            AND avg_view_duration_sec > 0
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      LEFT JOIN youtube_video_metrics subscriber_metric
        ON subscriber_metric.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
            AND subscribers IS NOT NULL
            AND (
              source <> 'youtube_api'
              OR COALESCE(views, 0) > 0
              OR COALESCE(likes, 0) > 0
              OR COALESCE(comments, 0) > 0
              OR COALESCE(shares, 0) > 0
              OR COALESCE(avg_view_duration_sec, 0) > 0
              OR COALESCE(retention_rate, 0) > 0
              OR COALESCE(subscribers, 0) <> 0
            )
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      LEFT JOIN youtube_video_metrics studio_lifetime
        ON studio_lifetime.id = (
          SELECT id FROM youtube_video_metrics
          WHERE video_id_ref = v.id
            AND source = 'studio_lifetime'
            AND subscribers IS NOT NULL
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      LEFT JOIN (
        SELECT video_id_ref, SUM(subscribers) AS subscribers, COUNT(*) AS subscriber_metrics_count
        FROM youtube_video_metrics
        WHERE source = 'youtube_api'
          AND subscribers IS NOT NULL
          AND (
            COALESCE(views, 0) > 0
            OR COALESCE(likes, 0) > 0
            OR COALESCE(comments, 0) > 0
            OR COALESCE(shares, 0) > 0
            OR COALESCE(avg_view_duration_sec, 0) > 0
            OR COALESCE(retention_rate, 0) > 0
            OR COALESCE(subscribers, 0) <> 0
          )
          AND (@subscriber_start_date IS NULL OR metric_date >= @subscriber_start_date)
          AND (@subscriber_end_date IS NULL OR metric_date <= @subscriber_end_date)
        GROUP BY video_id_ref
      ) subscriber_total ON subscriber_total.video_id_ref = v.id
      LEFT JOIN (
        SELECT video_id_ref, COUNT(*) AS metrics_count
        FROM youtube_video_metrics
        GROUP BY video_id_ref
      ) mc ON mc.video_id_ref = v.id
      WHERE v.product_id = @product_id
      ORDER BY v.published_at DESC, v.id DESC
    `).all({
      product_id: productId,
      subscriber_start_date: options.subscriberStartDate ?? null,
      subscriber_end_date: options.subscriberEndDate ?? null,
    }) as YoutubeVideo[];
  },

  findById(id: number): YoutubeVideo | null {
    return getDb().prepare('SELECT * FROM youtube_videos WHERE id = ?').get(id) as YoutubeVideo | undefined ?? null;
  },

  create(input: YoutubeVideoInput): YoutubeVideo {
    const db = getDb();
    const tx = db.transaction(() => {
      const info = db.prepare(`
        INSERT INTO youtube_videos
          (product_id, video_id, title, url, channel, video_type, published_at, note, created_by, thumbnail_url, duration_seconds, source_url, youtube_channel_id)
        VALUES
          (@product_id, @video_id, @title, @url, @channel, @video_type, @published_at, @note, @created_by, @thumbnail_url, @duration_seconds, @source_url, @youtube_channel_id)
      `).run({
        product_id: input.product_id ?? null,
        video_id: input.video_id ?? null,
        title: input.title,
        url: input.url ?? null,
        channel: input.channel ?? null,
        video_type: input.video_type || 'promo',
        published_at: input.published_at,
        note: input.note ?? null,
        created_by: input.created_by ?? null,
        thumbnail_url: input.thumbnail_url ?? null,
        duration_seconds: normalizeNumber(input.duration_seconds),
        source_url: input.source_url ?? input.url ?? null,
        youtube_channel_id: normalizeNumber(input.youtube_channel_id),
      });
      const id = info.lastInsertRowid as number;
      if (input.metric_date || input.views != null || input.retention_rate != null || input.avg_view_duration_sec != null || input.subscribers != null) {
        db.prepare(`
          INSERT INTO youtube_video_metrics
            (video_id_ref, metric_date, source, source_detail, views, impressions, ctr, avg_view_duration_sec, retention_rate, subscribers, likes, comments, shares)
          VALUES
            (@video_id_ref, @metric_date, @source, @source_detail, @views, @impressions, @ctr, @avg_view_duration_sec, @retention_rate, @subscribers, @likes, @comments, @shares)
        `).run({
          video_id_ref: id,
          metric_date: input.metric_date || input.published_at,
          source: input.source || 'manual_override',
          source_detail: input.source_detail ?? null,
          views: normalizeNumber(input.views),
          impressions: normalizeNumber(input.impressions),
          ctr: normalizeNumber(input.ctr),
          avg_view_duration_sec: normalizeNumber(input.avg_view_duration_sec),
          retention_rate: normalizeNumber(input.retention_rate),
          subscribers: normalizeNumber(input.subscribers),
          likes: normalizeNumber(input.likes),
          comments: normalizeNumber(input.comments),
          shares: normalizeNumber(input.shares),
        });
      }
      return id;
    });
    const id = tx();
    const created = db.prepare(`
      SELECT v.*, p.name AS product_name
      FROM youtube_videos v
      LEFT JOIN products p ON p.id = v.product_id
      WHERE v.id = ?
    `).get(id) as YoutubeVideo | undefined;
    if (!created) throw new Error('youtube video create returned no row');
    return created;
  },

  delete(id: number): boolean {
    const info = getDb().prepare('DELETE FROM youtube_videos WHERE id = ?').run(id);
    return info.changes > 0;
  },

  upsertImported(input: YoutubeVideoInput): YoutubeVideo {
    const db = getDb();
    const existing = input.video_id
      ? db.prepare('SELECT id FROM youtube_videos WHERE video_id = ?').get(input.video_id) as { id: number } | undefined
      : undefined;
    if (!existing) return this.create(input);

    db.prepare(`
      UPDATE youtube_videos SET
        product_id=@product_id,
        title=@title,
        url=@url,
        channel=@channel,
        video_type=@video_type,
        published_at=@published_at,
        note=COALESCE(@note, note),
        thumbnail_url=@thumbnail_url,
        duration_seconds=@duration_seconds,
        source_url=@source_url,
        youtube_channel_id=COALESCE(@youtube_channel_id, youtube_channel_id),
        updated_at=datetime('now')
      WHERE id=@id
    `).run({
      id: existing.id,
      product_id: input.product_id ?? null,
      title: input.title,
      url: input.url ?? null,
      channel: input.channel ?? null,
      video_type: input.video_type || 'promo',
      published_at: input.published_at,
      note: input.note ?? null,
      thumbnail_url: input.thumbnail_url ?? null,
      duration_seconds: normalizeNumber(input.duration_seconds),
      source_url: input.source_url ?? input.url ?? null,
      youtube_channel_id: normalizeNumber(input.youtube_channel_id),
    });

    if (input.metric_date || input.views != null || input.impressions != null || input.subscribers != null) {
      this.upsertMetric(existing.id, {
        metric_date: input.metric_date || new Date().toISOString().slice(0, 10),
        source: input.source || 'public_estimate',
        source_detail: input.source_detail ?? null,
        views: input.views,
        impressions: input.impressions,
        ctr: input.ctr,
        avg_view_duration_sec: input.avg_view_duration_sec,
        retention_rate: input.retention_rate,
        subscribers: input.subscribers,
        likes: input.likes,
        comments: input.comments,
        shares: input.shares,
      });
    }

    return db.prepare('SELECT * FROM youtube_videos WHERE id = ?').get(existing.id) as YoutubeVideo;
  },

  listMetrics(videoId: number): YoutubeMetric[] {
    return getDb().prepare(`
      SELECT m.*
      FROM youtube_video_metrics m
      WHERE m.video_id_ref = ?
      ORDER BY m.metric_date ASC,
               CASE
                 WHEN m.source = 'manual_override' THEN 100
                 WHEN m.source IN ('studio_csv', 'studio_scrape') THEN 95
                 WHEN m.source = 'public_estimate' THEN 96
                 WHEN m.source = 'youtube_api' THEN 80
                 ELSE 50
               END DESC,
               m.updated_at DESC,
               m.id DESC
    `).all(videoId) as YoutubeMetric[];
  },

  upsertMetric(videoId: number, input: YoutubeMetricInput): YoutubeMetric {
    const db = getDb();
    db.prepare(`
      INSERT INTO youtube_video_metrics
        (video_id_ref, metric_date, source, source_detail, views, impressions, ctr, avg_view_duration_sec, retention_rate, subscribers, likes, comments, shares)
      VALUES
        (@video_id_ref, @metric_date, @source, @source_detail, @views, @impressions, @ctr, @avg_view_duration_sec, @retention_rate, @subscribers, @likes, @comments, @shares)
      ON CONFLICT(video_id_ref, metric_date, source) DO UPDATE SET
        source_detail=excluded.source_detail,
        views=excluded.views,
        impressions=excluded.impressions,
        ctr=excluded.ctr,
        avg_view_duration_sec=excluded.avg_view_duration_sec,
        retention_rate=excluded.retention_rate,
        subscribers=excluded.subscribers,
        likes=excluded.likes,
        comments=excluded.comments,
        shares=excluded.shares,
        updated_at=datetime('now')
    `).run({
      video_id_ref: videoId,
      metric_date: input.metric_date,
      source: input.source || 'manual_override',
      source_detail: input.source_detail ?? null,
      views: normalizeNumber(input.views),
      impressions: normalizeNumber(input.impressions),
      ctr: normalizeNumber(input.ctr),
      avg_view_duration_sec: normalizeNumber(input.avg_view_duration_sec),
      retention_rate: normalizeNumber(input.retention_rate),
      subscribers: normalizeNumber(input.subscribers),
      likes: normalizeNumber(input.likes),
      comments: normalizeNumber(input.comments),
      shares: normalizeNumber(input.shares),
    });
    return db.prepare(`
      SELECT *
      FROM youtube_video_metrics
      WHERE video_id_ref = ? AND metric_date = ? AND source = ?
    `).get(videoId, input.metric_date, input.source || 'manual_override') as YoutubeMetric;
  },
};
