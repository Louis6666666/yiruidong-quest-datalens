CREATE TABLE IF NOT EXISTS youtube_channel_metrics (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id_ref  INTEGER NOT NULL,
  period_start    TEXT NOT NULL,
  period_end      TEXT NOT NULL,
  source          TEXT NOT NULL DEFAULT 'youtube_analytics_api',
  source_detail   TEXT,
  subscribers     INTEGER,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (channel_id_ref) REFERENCES youtube_channels(id) ON DELETE CASCADE,
  UNIQUE(channel_id_ref, period_start, period_end, source)
);

