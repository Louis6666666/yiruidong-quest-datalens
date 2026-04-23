-- Scheduler configuration for automatic data collection
CREATE TABLE IF NOT EXISTS scheduler_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'weekly',          -- 'weekly' | 'daily'
  day_of_week INTEGER NOT NULL DEFAULT 1,       -- 0=Sun, 1=Mon, ..., 6=Sat (used when mode='weekly')
  hour INTEGER NOT NULL DEFAULT 3,              -- 0-23
  minute INTEGER NOT NULL DEFAULT 0,            -- 0-59
  updated_at TEXT
);

-- Insert default config (disabled)
INSERT OR IGNORE INTO scheduler_config (id, enabled, mode, day_of_week, hour, minute)
VALUES (1, 0, 'weekly', 1, 3, 0);
