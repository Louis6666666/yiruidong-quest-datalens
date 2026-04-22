-- 005_fix_schema.sql
-- Fix panel schema discrepancies: add missing columns.

-- panel_revenue: add total_refunds and ts_refunds for revenue breakdown
ALTER TABLE panel_revenue ADD COLUMN total_refunds REAL;
ALTER TABLE panel_revenue ADD COLUMN ts_refunds TEXT;

-- panel_engagement: add retention_weekly_7d
ALTER TABLE panel_engagement ADD COLUMN retention_weekly_7d TEXT;

-- Copy existing retention_data into retention_weekly_7d
UPDATE panel_engagement SET retention_weekly_7d = retention_data WHERE retention_data IS NOT NULL;
