PRAGMA foreign_keys=off;

CREATE TABLE IF NOT EXISTS youtube_video_metrics_new (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id_ref           INTEGER NOT NULL REFERENCES youtube_videos(id) ON DELETE CASCADE,
  metric_date            TEXT NOT NULL,
  source                 TEXT NOT NULL DEFAULT 'public_estimate',
  source_detail          TEXT,
  views                  INTEGER,
  impressions            INTEGER,
  ctr                    REAL,
  avg_view_duration_sec  REAL,
  retention_rate         REAL,
  likes                  INTEGER,
  comments               INTEGER,
  shares                 INTEGER,
  created_at             TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at             TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(video_id_ref, metric_date, source)
);

INSERT OR IGNORE INTO youtube_video_metrics_new
  (id, video_id_ref, metric_date, source, source_detail, views, impressions, ctr,
   avg_view_duration_sec, retention_rate, likes, comments, shares, created_at, updated_at)
SELECT
  id,
  video_id_ref,
  metric_date,
  'public_estimate',
  NULL,
  views,
  impressions,
  ctr,
  avg_view_duration_sec,
  retention_rate,
  likes,
  comments,
  shares,
  created_at,
  updated_at
FROM youtube_video_metrics;

DROP TABLE youtube_video_metrics;
ALTER TABLE youtube_video_metrics_new RENAME TO youtube_video_metrics;

CREATE INDEX IF NOT EXISTS idx_youtube_video_metrics_video_date
  ON youtube_video_metrics(video_id_ref, metric_date);

CREATE INDEX IF NOT EXISTS idx_youtube_video_metrics_source
  ON youtube_video_metrics(source, metric_date);

PRAGMA foreign_keys=on;
