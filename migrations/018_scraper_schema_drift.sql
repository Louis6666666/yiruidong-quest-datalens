-- 018_scraper_schema_drift.sql
-- Align live SQLite schema with fields currently written by the panel models.

ALTER TABLE panel_overview ADD COLUMN rating_5_count INTEGER;
ALTER TABLE panel_overview ADD COLUMN rating_4_count INTEGER;
ALTER TABLE panel_overview ADD COLUMN rating_3_count INTEGER;
ALTER TABLE panel_overview ADD COLUMN rating_2_count INTEGER;
ALTER TABLE panel_overview ADD COLUMN rating_1_count INTEGER;

ALTER TABLE panel_revenue ADD COLUMN ts_addon_entitlements TEXT;
