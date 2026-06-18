CREATE TABLE IF NOT EXISTS youtube_channels (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id            TEXT REFERENCES products(id) ON DELETE SET NULL,
  display_name          TEXT NOT NULL,
  source_url            TEXT NOT NULL,
  channel_id            TEXT,
  handle                TEXT,
  video_type            TEXT NOT NULL DEFAULT 'promo',
  sync_enabled          INTEGER NOT NULL DEFAULT 1,
  sync_status           TEXT NOT NULL DEFAULT 'idle',
  last_video_sync_at    TEXT,
  last_analytics_sync_at TEXT,
  last_studio_sync_at   TEXT,
  next_sync_at          TEXT,
  last_error            TEXT,
  created_by            INTEGER REFERENCES users(id),
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_youtube_channels_source_url
  ON youtube_channels(source_url);

CREATE INDEX IF NOT EXISTS idx_youtube_channels_status
  ON youtube_channels(sync_enabled, sync_status, next_sync_at);

ALTER TABLE youtube_videos ADD COLUMN youtube_channel_id INTEGER REFERENCES youtube_channels(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_youtube_videos_youtube_channel
  ON youtube_videos(youtube_channel_id, published_at);

CREATE TABLE IF NOT EXISTS youtube_sync_runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id     INTEGER REFERENCES youtube_channels(id) ON DELETE SET NULL,
  sync_type      TEXT NOT NULL,
  status         TEXT NOT NULL,
  started_at     TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at    TEXT,
  videos_seen    INTEGER NOT NULL DEFAULT 0,
  videos_imported INTEGER NOT NULL DEFAULT 0,
  metrics_written INTEGER NOT NULL DEFAULT 0,
  error          TEXT,
  created_by     INTEGER REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_youtube_sync_runs_channel_started
  ON youtube_sync_runs(channel_id, started_at DESC);
