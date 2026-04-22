-- Migration 001: Initial schema

CREATE TABLE IF NOT EXISTS products (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id      TEXT    NOT NULL UNIQUE,  -- Meta app ID
  name        TEXT    NOT NULL,
  platform    TEXT    NOT NULL DEFAULT 'quest',  -- quest | rift | mobile
  genre       TEXT,
  release_date TEXT,
  is_active   INTEGER NOT NULL DEFAULT 1,
  meta        TEXT,                              -- JSON blob for extra fields
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS weekly_metrics (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  week_start      TEXT    NOT NULL,  -- ISO date Monday
  downloads       INTEGER,
  revenue         REAL,
  dau             INTEGER,
  mau             INTEGER,
  retention_d1    REAL,
  retention_d7    REAL,
  retention_d30   REAL,
  rating_avg      REAL,
  rating_count    INTEGER,
  refund_rate     REAL,
  raw_data_id     INTEGER REFERENCES raw_data(id),
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(product_id, week_start)
);

CREATE TABLE IF NOT EXISTS raw_data (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id      INTEGER REFERENCES scraping_jobs(id),
  product_id  INTEGER REFERENCES products(id),
  source_url  TEXT,
  payload     TEXT    NOT NULL,  -- raw JSON from Meta dashboard
  scraped_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS scraping_jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  status      TEXT    NOT NULL DEFAULT 'pending',  -- pending | running | success | failed
  job_type    TEXT    NOT NULL DEFAULT 'metrics',  -- metrics | login | full
  started_at  TEXT,
  finished_at TEXT,
  error       TEXT,
  meta        TEXT,   -- JSON: products targeted, date range, etc.
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  cookies     TEXT,   -- JSON array of Playwright cookies
  user_agent  TEXT,
  logged_in   INTEGER NOT NULL DEFAULT 0,
  last_check  TEXT,
  expires_at  TEXT,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_weekly_metrics_product ON weekly_metrics(product_id);
CREATE INDEX IF NOT EXISTS idx_weekly_metrics_week    ON weekly_metrics(week_start);
CREATE INDEX IF NOT EXISTS idx_raw_data_job           ON raw_data(job_id);
CREATE INDEX IF NOT EXISTS idx_scraping_jobs_status   ON scraping_jobs(status);
