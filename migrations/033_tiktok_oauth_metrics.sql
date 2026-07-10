ALTER TABLE tiktok_accounts ADD COLUMN open_id TEXT;
ALTER TABLE tiktok_accounts ADD COLUMN union_id TEXT;
ALTER TABLE tiktok_accounts ADD COLUMN avatar_url TEXT;
ALTER TABLE tiktok_accounts ADD COLUMN access_token TEXT;
ALTER TABLE tiktok_accounts ADD COLUMN refresh_token TEXT;
ALTER TABLE tiktok_accounts ADD COLUMN token_expires_at TEXT;
ALTER TABLE tiktok_accounts ADD COLUMN refresh_expires_at TEXT;
ALTER TABLE tiktok_accounts ADD COLUMN scopes TEXT;
ALTER TABLE tiktok_accounts ADD COLUMN oauth_connected_at TEXT;

ALTER TABLE tiktok_video_metrics ADD COLUMN active_count INTEGER;
ALTER TABLE tiktok_video_metrics ADD COLUMN active_rate REAL;
ALTER TABLE tiktok_video_metrics ADD COLUMN completion_3s_rate REAL;
ALTER TABLE tiktok_video_metrics ADD COLUMN apv REAL;
