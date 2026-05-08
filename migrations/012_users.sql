-- 012_users.sql — user authentication + role-based authorization.
--
-- Per the 2026-05-08 design discussion:
--   - admin-invite registration (no public sign-up endpoint; admin creates
--     users via the user-management UI; the very first admin is bootstrapped
--     via the create-admin CLI script).
--   - three-tier role: viewer < operator < admin.
--   - server-side sessions: random 32-byte token in an HttpOnly cookie,
--     looked up against user_sessions on every authed request.
--
-- Existing /api/auth/* routes are Meta-side cookie management (NOT user
-- auth) and are intentionally untouched by this migration.

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
  display_name  TEXT,
  is_active     INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS user_sessions (
  token       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  ip          TEXT,
  user_agent  TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
