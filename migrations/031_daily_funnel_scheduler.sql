-- Add a dedicated daily funnel task type. SQLite cannot relax a CHECK
-- constraint in-place, so rebuild scheduler_tasks with the expanded
-- granularity set.

PRAGMA foreign_keys=off;

CREATE TABLE IF NOT EXISTS scheduler_tasks_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  granularity TEXT NOT NULL CHECK (granularity IN ('weekly','monthly','daily_funnel')),
  cadence TEXT NOT NULL CHECK (cadence IN ('daily','weekly','monthly')),
  day_of_week INTEGER,
  day_of_month INTEGER,
  hour INTEGER NOT NULL DEFAULT 3,
  minute INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  label TEXT,
  last_run_at TEXT,
  last_run_status TEXT,
  last_run_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO scheduler_tasks_new
  (id, granularity, cadence, day_of_week, day_of_month, hour, minute, enabled, label,
   last_run_at, last_run_status, last_run_detail, created_at, updated_at)
SELECT
  id, granularity, cadence, day_of_week, day_of_month, hour, minute, enabled, label,
  last_run_at, last_run_status, last_run_detail, created_at, updated_at
FROM scheduler_tasks;

DROP TABLE scheduler_tasks;
ALTER TABLE scheduler_tasks_new RENAME TO scheduler_tasks;

CREATE INDEX IF NOT EXISTS idx_scheduler_tasks_enabled
  ON scheduler_tasks(enabled, granularity);

INSERT INTO scheduler_tasks
  (granularity, cadence, day_of_week, day_of_month, hour, minute, enabled, label)
SELECT
  'daily_funnel', 'daily', NULL, NULL, 0, 0, 1, 'Daily funnel collection for yesterday'
WHERE NOT EXISTS (
  SELECT 1
  FROM scheduler_tasks
  WHERE granularity = 'daily_funnel'
    AND cadence = 'daily'
);

PRAGMA foreign_keys=on;
