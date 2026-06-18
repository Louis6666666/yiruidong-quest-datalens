PRAGMA foreign_keys=off;

CREATE TABLE IF NOT EXISTS youtube_videos_new (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id       TEXT REFERENCES products(id) ON DELETE SET NULL,
  video_id         TEXT,
  title            TEXT NOT NULL,
  url              TEXT,
  channel          TEXT,
  video_type       TEXT NOT NULL DEFAULT 'promo',
  published_at     TEXT NOT NULL,
  note             TEXT,
  created_by       INTEGER REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
  thumbnail_url    TEXT,
  duration_seconds INTEGER,
  source_url       TEXT
);

INSERT INTO youtube_videos_new
  (id, product_id, video_id, title, url, channel, video_type, published_at, note, created_by,
   created_at, updated_at, thumbnail_url, duration_seconds, source_url)
SELECT
  id, product_id, video_id, title, url, channel, video_type, published_at, note, created_by,
  created_at, updated_at, thumbnail_url, duration_seconds, source_url
FROM youtube_videos;

DROP TABLE youtube_videos;
ALTER TABLE youtube_videos_new RENAME TO youtube_videos;

CREATE INDEX IF NOT EXISTS idx_youtube_videos_product_date
  ON youtube_videos(product_id, published_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_youtube_videos_video_id_unique
  ON youtube_videos(video_id)
  WHERE video_id IS NOT NULL AND video_id != '';

PRAGMA foreign_keys=on;
