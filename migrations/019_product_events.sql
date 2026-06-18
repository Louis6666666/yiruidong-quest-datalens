-- 019_product_events.sql
-- Product-level annotation events shown on comparison charts.

CREATE TABLE IF NOT EXISTS product_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  event_type  TEXT NOT NULL DEFAULT 'other',
  start_date  TEXT NOT NULL,
  end_date    TEXT NOT NULL,
  note        TEXT,
  color       TEXT,
  created_by  INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (event_type IN ('promotion', 'advertising', 'release', 'holiday', 'other')),
  CHECK (start_date <= end_date)
);

CREATE INDEX IF NOT EXISTS idx_product_events_product_dates
  ON product_events(product_id, start_date, end_date);
