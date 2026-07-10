-- 035_raw_metric_split.sql
-- Raw metric architecture split:
--   1) raw_additive_metrics: additive daily facts only.
--   2) raw_snapshot_metrics: non-additive / period-scoped snapshots.
--   3) funnel_attribution_status: canonical funnel attribution selection state.

CREATE TABLE IF NOT EXISTS raw_additive_metrics (
  product_id           TEXT NOT NULL REFERENCES products(id),
  metric_date          TEXT NOT NULL,
  source_panel         TEXT NOT NULL,
  metric_name          TEXT NOT NULL,
  attribution          TEXT NOT NULL DEFAULT '',
  surface              TEXT NOT NULL DEFAULT '',
  value                REAL NOT NULL,
  source_snapshot_date TEXT,
  source_period_days   INTEGER,
  run_id               TEXT,
  quality              TEXT NOT NULL DEFAULT 'observed'
    CHECK(quality IN ('observed','event_fallback','last_touch_verified','manual')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (product_id, metric_date, source_panel, metric_name, attribution, surface)
);

CREATE INDEX IF NOT EXISTS idx_raw_additive_lookup
  ON raw_additive_metrics(product_id, source_panel, metric_name, metric_date);

CREATE INDEX IF NOT EXISTS idx_raw_additive_attr_lookup
  ON raw_additive_metrics(product_id, source_panel, attribution, metric_date);

CREATE TABLE IF NOT EXISTS raw_snapshot_metrics (
  product_id           TEXT NOT NULL REFERENCES products(id),
  snapshot_date        TEXT NOT NULL,
  period               TEXT NOT NULL CHECK(period IN ('day','week','month')),
  source_panel         TEXT NOT NULL,
  metric_name          TEXT NOT NULL,
  attribution          TEXT NOT NULL DEFAULT '',
  surface              TEXT NOT NULL DEFAULT '',
  value                REAL,
  source_snapshot_date TEXT,
  source_period_days   INTEGER,
  run_id               TEXT,
  is_calculated        INTEGER NOT NULL DEFAULT 0,
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (product_id, snapshot_date, period, source_panel, metric_name, attribution, surface)
);

CREATE INDEX IF NOT EXISTS idx_raw_snapshot_lookup
  ON raw_snapshot_metrics(product_id, source_panel, metric_name, period, snapshot_date);

CREATE INDEX IF NOT EXISTS idx_raw_snapshot_attr_lookup
  ON raw_snapshot_metrics(product_id, source_panel, attribution, period, snapshot_date);

CREATE TABLE IF NOT EXISTS funnel_attribution_status (
  product_id           TEXT NOT NULL REFERENCES products(id),
  snapshot_date        TEXT NOT NULL,
  period               TEXT NOT NULL CHECK(period IN ('day','week','month')),
  preferred_attribution TEXT NOT NULL
    CHECK(preferred_attribution IN ('event surface','last-touch surface')),
  status               TEXT NOT NULL
    CHECK(status IN ('event_fallback','last_touch_pending','last_touch_ready')),
  event_snapshot_date  TEXT,
  last_touch_snapshot_date TEXT,
  last_touch_checked_at TEXT,
  reason               TEXT,
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (product_id, snapshot_date, period)
);

CREATE INDEX IF NOT EXISTS idx_funnel_attr_status_lookup
  ON funnel_attribution_status(product_id, period, snapshot_date, preferred_attribution);
