-- Raw CSV archive: preserves original platform downloads for data safety and reprocessing
CREATE TABLE IF NOT EXISTS raw_downloads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL,
  panel TEXT NOT NULL,
  snapshot_date TEXT NOT NULL,
  period_days INTEGER NOT NULL DEFAULT 7,
  label TEXT NOT NULL,
  filename TEXT,
  content TEXT NOT NULL,
  content_hash TEXT,
  downloaded_at TEXT NOT NULL,
  run_id TEXT,
  UNIQUE(product_id, panel, snapshot_date, period_days, label)
);

CREATE INDEX IF NOT EXISTS idx_raw_downloads_snapshot
  ON raw_downloads(product_id, snapshot_date);
