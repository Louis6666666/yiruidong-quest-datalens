CREATE TABLE IF NOT EXISTS tiktok_accounts (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id        TEXT REFERENCES products(id) ON DELETE SET NULL,
  display_name      TEXT NOT NULL,
  source_url        TEXT NOT NULL,
  handle            TEXT,
  sync_enabled      INTEGER NOT NULL DEFAULT 1,
  sync_status       TEXT NOT NULL DEFAULT 'idle',
  last_video_sync_at TEXT,
  last_error        TEXT,
  created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tiktok_accounts_source_url
  ON tiktok_accounts(source_url);

CREATE TABLE IF NOT EXISTS tiktok_videos (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id        TEXT REFERENCES products(id) ON DELETE SET NULL,
  tiktok_account_id INTEGER REFERENCES tiktok_accounts(id) ON DELETE SET NULL,
  video_id          TEXT,
  title             TEXT NOT NULL,
  url               TEXT,
  account           TEXT,
  published_at      TEXT NOT NULL,
  thumbnail_url     TEXT,
  duration_seconds  INTEGER,
  source_url        TEXT,
  note              TEXT,
  created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tiktok_videos_video_id_unique
  ON tiktok_videos(video_id)
  WHERE video_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tiktok_videos_account_date
  ON tiktok_videos(tiktok_account_id, published_at);

CREATE TABLE IF NOT EXISTS tiktok_video_metrics (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id_ref            INTEGER NOT NULL REFERENCES tiktok_videos(id) ON DELETE CASCADE,
  metric_date             TEXT NOT NULL,
  source                  TEXT NOT NULL DEFAULT 'manual',
  source_detail           TEXT,
  views                   INTEGER,
  likes                   INTEGER,
  comments                INTEGER,
  shares                  INTEGER,
  subscribers             INTEGER,
  avg_view_duration_sec   REAL,
  retention_rate          REAL,
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at              TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(video_id_ref, metric_date, source)
);

CREATE INDEX IF NOT EXISTS idx_tiktok_video_metrics_video_date
  ON tiktok_video_metrics(video_id_ref, metric_date);
