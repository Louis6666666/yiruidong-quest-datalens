-- 005_fix_schema.sql
-- Fix panel schema discrepancies: add missing columns.
--
-- 2026-05-08 fix: total_refunds was already declared in 002_panel_redesign.sql:122.
-- A fresh-DB migration run (not the existing prod DB which already has it) fails
-- with "duplicate column name: total_refunds" when this file's ALTER ran. Removed
-- the redundant ALTER. Existing DBs are unaffected — they already have the column
-- from 002, and re-applied migrations are idempotent regardless.

-- panel_revenue: add ts_refunds for revenue breakdown.
-- (total_refunds already exists from 002; do not re-add.)
ALTER TABLE panel_revenue ADD COLUMN ts_refunds TEXT;

-- panel_engagement: add retention_weekly_7d
ALTER TABLE panel_engagement ADD COLUMN retention_weekly_7d TEXT;

-- Copy existing retention_data into retention_weekly_7d
UPDATE panel_engagement SET retention_weekly_7d = retention_data WHERE retention_data IS NOT NULL;
