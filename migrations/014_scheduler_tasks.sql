-- Multi-task scheduler. Replaces the implicit "single row in scheduler_config
-- drives one weekly timer" model with N independent tasks, each with its own
-- granularity (weekly = period_days=7 scrape; monthly = period_days>=28 scrape)
-- and cadence (daily / weekly / monthly tick).
--
-- The legacy scheduler_config row is preserved for backward compat reads;
-- scheduler.ts now seeds an equivalent task into this table on first boot
-- (when the table is empty) so the existing 03:00 daily behaviour rolls
-- forward without any operator action.

CREATE TABLE IF NOT EXISTS scheduler_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,

  -- What this task scrapes.
  --   weekly  -> ScrapingWorker.run({}) with no productDateRanges → last
  --              completed natural week, full CSV path
  --   monthly -> ScrapingWorker.run({ productDateRanges: [...] }) covering
  --              last completed natural month, DOM-only KPI path
  granularity TEXT NOT NULL CHECK (granularity IN ('weekly','monthly')),

  -- How often the task fires.
  --   daily   -> every day at hour:minute
  --   weekly  -> every week on day_of_week at hour:minute (0=Sun..6=Sat)
  --   monthly -> on day_of_month at hour:minute (1..31; clipped to month length)
  cadence TEXT NOT NULL CHECK (cadence IN ('daily','weekly','monthly')),

  day_of_week INTEGER,    -- used when cadence='weekly'
  day_of_month INTEGER,   -- used when cadence='monthly'
  hour INTEGER NOT NULL DEFAULT 3,
  minute INTEGER NOT NULL DEFAULT 0,

  enabled INTEGER NOT NULL DEFAULT 1,
  label TEXT,             -- operator-friendly description

  -- Bookkeeping for /api/scrape/scheduler/tasks GET
  last_run_at TEXT,
  last_run_status TEXT,   -- 'success' | 'partial' | 'rate-limited' | 'error' | 'skipped'
  last_run_detail TEXT,

  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_scheduler_tasks_enabled
  ON scheduler_tasks(enabled, granularity);
