ALTER TABLE youtube_videos ADD COLUMN thumbnail_url TEXT;
ALTER TABLE youtube_videos ADD COLUMN duration_seconds INTEGER;
ALTER TABLE youtube_videos ADD COLUMN source_url TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_youtube_videos_video_id_unique
  ON youtube_videos(video_id)
  WHERE video_id IS NOT NULL AND video_id != '';
