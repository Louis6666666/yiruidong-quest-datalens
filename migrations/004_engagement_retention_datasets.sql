-- 004_engagement_retention_datasets.sql
-- Add three additional retention dataset columns to panel_engagement

ALTER TABLE panel_engagement ADD COLUMN retention_weekly_30d TEXT;
ALTER TABLE panel_engagement ADD COLUMN retention_monthly_7d TEXT;
ALTER TABLE panel_engagement ADD COLUMN retention_monthly_30d TEXT;
