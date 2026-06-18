CREATE TABLE IF NOT EXISTS youtube_videos (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id   TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  video_id     TEXT,
  title        TEXT NOT NULL,
  url          TEXT,
  channel      TEXT,
  video_type   TEXT NOT NULL DEFAULT 'promo',
  published_at TEXT NOT NULL,
  note         TEXT,
  created_by   INTEGER REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_youtube_videos_product_date
  ON youtube_videos(product_id, published_at);

CREATE TABLE IF NOT EXISTS youtube_video_metrics (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id_ref           INTEGER NOT NULL REFERENCES youtube_videos(id) ON DELETE CASCADE,
  metric_date            TEXT NOT NULL,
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
  UNIQUE(video_id_ref, metric_date)
);

CREATE INDEX IF NOT EXISTS idx_youtube_video_metrics_video_date
  ON youtube_video_metrics(video_id_ref, metric_date);
