-- 003_funnel_attribution_unique.sql
-- Allow storing multiple Funnel attribution scopes for the same product/week.

DROP TABLE IF EXISTS panel_funnel_new;

CREATE TABLE panel_funnel_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL REFERENCES products(id),
  snapshot_date TEXT NOT NULL,
  period_days INTEGER DEFAULT 28,
  attribution TEXT DEFAULT 'last-touch surface',
  delay_days INTEGER DEFAULT 3,
  reach INTEGER,
  clicks INTEGER,
  conversions INTEGER,
  wishlist_adds INTEGER,
  reach_to_click_rate REAL,
  click_to_conversion_rate REAL,
  reach_to_conversion_rate REAL,
  active_wishlists INTEGER,
  wishlist_additions INTEGER,
  wishlist_purchases INTEGER,
  wishlist_deletions INTEGER,
  surface_totals TEXT,
  surface_rates TEXT,
  ts_funnel TEXT,
  ts_conversion TEXT,
  ts_wishlist_90d TEXT,
  ts_wishlist TEXT,
  run_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(product_id, snapshot_date, period_days, attribution)
);

INSERT OR REPLACE INTO panel_funnel_new (
  id, product_id, snapshot_date, period_days, attribution, delay_days,
  reach, clicks, conversions, wishlist_adds,
  reach_to_click_rate, click_to_conversion_rate, reach_to_conversion_rate,
  active_wishlists, wishlist_additions, wishlist_purchases, wishlist_deletions,
  surface_totals, surface_rates,
  ts_funnel, ts_conversion, ts_wishlist_90d, ts_wishlist, run_id, created_at
)
SELECT
  id, product_id, snapshot_date, period_days,
  COALESCE(attribution, 'last-touch surface'), delay_days,
  reach, clicks, conversions, wishlist_adds,
  reach_to_click_rate, click_to_conversion_rate, reach_to_conversion_rate,
  active_wishlists, wishlist_additions, wishlist_purchases, wishlist_deletions,
  surface_totals, surface_rates,
  ts_funnel, ts_conversion, ts_wishlist_90d, ts_wishlist, run_id, created_at
FROM panel_funnel;

DROP TABLE panel_funnel;
ALTER TABLE panel_funnel_new RENAME TO panel_funnel;

CREATE INDEX IF NOT EXISTS idx_funnel_product ON panel_funnel(product_id, snapshot_date);
