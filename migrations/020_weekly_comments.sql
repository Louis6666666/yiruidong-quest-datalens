CREATE TABLE IF NOT EXISTS weekly_comments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id      TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  week_start      TEXT NOT NULL,
  week_end        TEXT NOT NULL,
  metric_key      TEXT NOT NULL,
  dimension_type  TEXT NOT NULL DEFAULT 'total',
  dimension_value TEXT NOT NULL DEFAULT 'all',
  problem_type    TEXT NOT NULL DEFAULT 'other',
  comment_text    TEXT NOT NULL,
  data_value      REAL,
  created_by      INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (week_start <= week_end),
  CHECK (dimension_type IN ('total', 'surface', 'revenue_component', 'product', 'event', 'custom')),
  CHECK (problem_type IN ('growth', 'decline', 'anomaly', 'promotion_effect', 'advertising_effect', 'release_effect', 'other'))
);

CREATE INDEX IF NOT EXISTS idx_weekly_comments_context
  ON weekly_comments(product_id, week_end, metric_key, dimension_type, dimension_value);

CREATE INDEX IF NOT EXISTS idx_weekly_comments_created
  ON weekly_comments(created_at);
