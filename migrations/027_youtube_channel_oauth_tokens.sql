PRAGMA foreign_keys=off;

CREATE TABLE IF NOT EXISTS youtube_oauth_tokens_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id    INTEGER NOT NULL REFERENCES youtube_channels(id) ON DELETE CASCADE,
  access_token  TEXT,
  refresh_token TEXT,
  scope         TEXT,
  token_type    TEXT,
  expiry_date   INTEGER,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(channel_id)
);

INSERT OR IGNORE INTO youtube_oauth_tokens_new
  (channel_id, access_token, refresh_token, scope, token_type, expiry_date, created_at, updated_at)
SELECT
  c.id,
  t.access_token,
  t.refresh_token,
  t.scope,
  t.token_type,
  t.expiry_date,
  COALESCE(t.created_at, datetime('now')),
  COALESCE(t.updated_at, datetime('now'))
FROM youtube_channels c
CROSS JOIN youtube_oauth_tokens t
WHERE t.refresh_token IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM youtube_oauth_tokens_new existing WHERE existing.channel_id = c.id);

DROP TABLE youtube_oauth_tokens;
ALTER TABLE youtube_oauth_tokens_new RENAME TO youtube_oauth_tokens;

CREATE UNIQUE INDEX IF NOT EXISTS idx_youtube_oauth_tokens_channel
  ON youtube_oauth_tokens(channel_id);

PRAGMA foreign_keys=on;
