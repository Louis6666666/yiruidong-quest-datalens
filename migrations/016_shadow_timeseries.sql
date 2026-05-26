-- Shadow time-series table: one row per (product, date, period, panel, attribution).
-- period = 'day'   → date is the exact calendar date; metrics come from daily CSV rows.
-- period = 'week'  → date is the week-end Sunday; metrics are Meta's pre-deduplicated weekly KPIs
--                    (e.g. WAU ≠ sum of DAU; use period filter to prevent incorrect aggregation).
-- period = 'month' → date is the month-end date; same non-aggregatable constraint.
--
-- Attribution is used for funnel (last-touch surface / event surface);
-- empty string '' for all other panels (avoids NULL in composite PK).
--
-- metrics: JSON object { metric_name: numeric_value }.
-- source_snapshot: the snapshot_date of the panel_* row that was promoted (traceability).
CREATE TABLE IF NOT EXISTS shadow_timeseries (
  product_id      TEXT NOT NULL,
  date            TEXT NOT NULL,
  period          TEXT NOT NULL CHECK(period IN ('day','week','month')),
  panel           TEXT NOT NULL,
  attribution     TEXT NOT NULL DEFAULT '',
  metrics         TEXT NOT NULL,
  source_snapshot TEXT,
  promoted_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (product_id, date, period, panel, attribution)
);

CREATE INDEX IF NOT EXISTS idx_shadow_ts_lookup
  ON shadow_timeseries (product_id, panel, period, date);
