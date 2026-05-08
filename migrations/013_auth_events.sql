-- 013_auth_events.sql — audit trail for authentication-relevant events.
--
-- Plumbed for forensics in a small-team / internal-LAN deployment: when
-- something feels wrong ("when did Tailang change Bob's role to operator?"
-- "did anyone fail to log in last week?") we want a queryable record
-- alongside the winston log files.
--
-- We DO NOT log /api/users/me reads or any other read-only traffic — only
-- state-changing or security-relevant actions, so the table grows slowly
-- (a few rows per active user per week, plus occasional admin actions).

CREATE TABLE IF NOT EXISTS auth_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type    TEXT NOT NULL,           -- login_success, login_fail, logout,
                                         -- password_change, role_change, deactivate,
                                         -- activate, user_created, sessions_revoked
  actor_id      INTEGER,                 -- user who initiated; NULL when caller wasn't authed
                                         -- (login_fail, login_success).
  target_user_id INTEGER,                -- user the action acted upon; equal to actor_id for
                                         -- self-actions (logout, password_change).
  ip            TEXT,
  user_agent    TEXT,
  detail        TEXT,                    -- free-form short description ("role: viewer→operator")
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_auth_events_target ON auth_events(target_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_events_type   ON auth_events(event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_events_time   ON auth_events(created_at DESC);
