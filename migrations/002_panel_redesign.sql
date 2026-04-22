-- 002_panel_redesign.sql
-- Redesigned schema: aligned with Meta Dashboard 5-panel data structure
-- Replaces 001_initial.sql schema entirely

-- Drop old migration schema tables (order matters for FK dependencies)
DROP TABLE IF EXISTS weekly_metrics;
DROP TABLE IF EXISTS raw_data;
DROP TABLE IF EXISTS scraping_jobs;
DROP TABLE IF EXISTS auth_sessions;
DROP TABLE IF EXISTS products;

-- ========== Products ==========
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT DEFAULT 'quest',
  status TEXT,
  build_version TEXT,
  category TEXT,
  organization TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ========== Collection Runs ==========
CREATE TABLE IF NOT EXISTS collection_runs (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL,
  completed_at TEXT,
  error TEXT,
  panels TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- ========== Panel 1: Overview ==========
CREATE TABLE IF NOT EXISTS panel_overview (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL REFERENCES products(id),
  snapshot_date TEXT NOT NULL,
  period_days INTEGER DEFAULT 28,
  -- Lifetime
  lifetime_addon_revenue REAL,
  lifetime_installs INTEGER,
  lifetime_active_users INTEGER,
  -- Period
  period_addon_revenue REAL,
  period_installs INTEGER,
  period_active_users INTEGER,
  -- MoM (decimal: 0.481 = +48.1%)
  mom_installs REAL,
  mom_active_users REAL,
  mom_addon_revenue REAL,
  -- Usage
  avg_time_spent_minutes REAL,
  -- Ratings
  rating_avg REAL,
  rating_count INTEGER,
  rating_5 REAL, rating_4 REAL, rating_3 REAL, rating_2 REAL, rating_1 REAL,
  -- Top countries JSON [{country, pct}]
  top_countries TEXT,
  -- Time series JSON [{date, value}]
  ts_addon_revenue TEXT,
  ts_installs TEXT,
  ts_active_users TEXT,
  ts_avg_time TEXT,
  run_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(product_id, snapshot_date, period_days)
);

-- ========== Panel 2: Funnel ==========
CREATE TABLE IF NOT EXISTS panel_funnel (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL REFERENCES products(id),
  snapshot_date TEXT NOT NULL,
  period_days INTEGER DEFAULT 28,
  attribution TEXT DEFAULT 'last-touch surface',
  delay_days INTEGER DEFAULT 3,
  -- Top-level
  reach INTEGER,
  clicks INTEGER,
  conversions INTEGER,
  wishlist_adds INTEGER,
  -- Rates (decimal)
  reach_to_click_rate REAL,
  click_to_conversion_rate REAL,
  reach_to_conversion_rate REAL,
  -- Wishlist
  active_wishlists INTEGER,
  wishlist_additions INTEGER,
  wishlist_purchases INTEGER,
  wishlist_deletions INTEGER,
  -- Surface breakdown [{surface, reach, clicks, conversions, wishlist}]
  surface_totals TEXT,
  -- Surface conversion rates [{surface, reach_to_click, click_to_conversion}]
  surface_rates TEXT,
  -- Time series [{date, reach, clicks, conversions, wishlist_adds}]
  ts_funnel TEXT,
  -- Conversion ts [{date, click_to_wishlist_rate, click_to_conversion_rate}]
  ts_conversion TEXT,
  -- Wishlist 90d [{date, conversions}]
  ts_wishlist_90d TEXT,
  -- Wishlist ts [{date, active, additions, purchases, deletions}]
  ts_wishlist TEXT,
  run_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(product_id, snapshot_date, period_days)
);

-- ========== Panel 3: Revenue ==========
CREATE TABLE IF NOT EXISTS panel_revenue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL REFERENCES products(id),
  snapshot_date TEXT NOT NULL,
  period_days INTEGER DEFAULT 28,
  total_revenue REAL,
  addon_revenue REAL,
  app_sales_revenue REAL,
  total_entitlements INTEGER,
  total_refunds REAL,
  -- TS: total revenue [{date, type('purchases'|'refunds'), revenue}]
  ts_total_revenue TEXT,
  -- TS: entitlement grants [{date, grant_reason, count}]
  ts_entitlement_grants TEXT,
  -- TS: addon revenue [{date, revenue, entitlements}]
  ts_addon_revenue TEXT,
  -- Addon items [{item, revenue, entitlements, first_time}]
  addon_items TEXT,
  run_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(product_id, snapshot_date, period_days)
);

-- ========== Panel 4: Add-on Content ==========
CREATE TABLE IF NOT EXISTS panel_addon_content (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL REFERENCES products(id),
  snapshot_date TEXT NOT NULL,
  period_days INTEGER DEFAULT 28,
  total_revenue REAL,
  total_entitlements INTEGER,
  -- TS: [{date, value}]
  ts_entitlements TEXT,
  ts_bundles TEXT,
  -- TS: [{date, recurring, first_time}]
  ts_first_time_vs_recurring TEXT,
  -- ARPU/ARPPU
  arpu REAL,
  arppu REAL,
  ts_arpu TEXT,
  ts_arppu TEXT,
  -- Sources [{source, revenue, entitlements}]
  entitlement_sources TEXT,
  -- Items [{item, revenue, entitlements, first_time}]
  addon_items TEXT,
  run_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(product_id, snapshot_date, period_days)
);

-- ========== Panel 5: User Engagement ==========
CREATE TABLE IF NOT EXISTS panel_engagement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL REFERENCES products(id),
  snapshot_date TEXT NOT NULL,
  period_days INTEGER DEFAULT 28,
  active_users INTEGER,
  avg_time_per_user_minutes REAL,
  avg_time_per_session_minutes REAL,
  -- TS: active users [{date, active_users}]
  ts_active_users TEXT,
  -- Growth [{date, new_users, retained_7d, retained_30d, resurrected_7d, resurrected_30d}]
  ts_growth TEXT,
  -- Time spent [{date, per_user_min, per_session_min}]
  ts_time_spent TEXT,
  -- Retention {cohort_size, window_size, cohorts: [{cohort_date, new_users, windows: [{window, retention_pct}]}]}
  retention_data TEXT,
  run_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(product_id, snapshot_date, period_days)
);

-- ========== Auth Sessions (for scraper) ==========
CREATE TABLE IF NOT EXISTS auth_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cookies TEXT NOT NULL,
  logged_in INTEGER DEFAULT 0,
  expires_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ========== Indexes ==========
CREATE INDEX IF NOT EXISTS idx_overview_product ON panel_overview(product_id, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_funnel_product ON panel_funnel(product_id, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_revenue_product ON panel_revenue(product_id, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_addon_product ON panel_addon_content(product_id, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_engagement_product ON panel_engagement(product_id, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_runs_product ON collection_runs(product_id);
