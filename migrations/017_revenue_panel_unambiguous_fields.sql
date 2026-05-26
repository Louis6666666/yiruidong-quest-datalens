-- Revenue panel field rename + new fields, per 2026-05-22 spec.
--
-- Background: `panel_revenue.total_entitlements` was misnamed — it always
-- stored ADDON entitlements (per csvMappers reading from revenue_addon_revenue_usd).
-- `total_revenue` was GROSS (= app_sales + addon_revenue, no refunds deducted)
-- but the Meta dashboard KPI shows NET (= gross - refunds), so frontend and
-- DB values silently diverged.
--
-- This migration ADDS new columns with unambiguous names. Old columns
-- (`total_revenue`, `total_entitlements`) stay for backward compat during
-- the transition and are populated by mirroring at migration time. Once
-- all callers switch to the new names, old columns will be dropped in a
-- future migration.

-- New scalar fields
ALTER TABLE panel_revenue ADD COLUMN gross_revenue        REAL;     -- = app_sales + addon_revenue (未扣退款)
ALTER TABLE panel_revenue ADD COLUMN net_revenue          REAL;     -- = gross_revenue - total_refunds (Meta KPI 口径)
ALTER TABLE panel_revenue ADD COLUMN addon_entitlements   INTEGER;  -- 内购授权数 (= 老的 total_entitlements)
ALTER TABLE panel_revenue ADD COLUMN app_entitlements     INTEGER;  -- 本体授权数合计 = copies_sold + key_entitlements
ALTER TABLE panel_revenue ADD COLUMN key_entitlements     INTEGER;  -- key 授权数 (reason != 'Copies sold' 合计；通常为 0)
ALTER TABLE panel_revenue ADD COLUMN copies_sold          INTEGER;  -- 本体售卖数合计
ALTER TABLE panel_revenue ADD COLUMN app_refunds          REAL;     -- 本体退款 USD
ALTER TABLE panel_revenue ADD COLUMN addon_refunds        REAL;     -- 内购退款 USD

-- Mirror existing old-name data to new names so backward-compat reads work.
-- These mirrors only set the new columns from clearly equivalent old ones:
--   gross_revenue       ← total_revenue  (semantically identical: gross)
--   addon_entitlements  ← total_entitlements  (data was already addon ent.)
-- The remaining new fields (app/key/copies/app_refunds/addon_refunds/
-- net_revenue) require parsing the raw CSV time series — rebuild-revenue-
-- from-raw.ts will fill these for all historical weeks.
UPDATE panel_revenue
SET gross_revenue      = total_revenue
WHERE gross_revenue IS NULL;

UPDATE panel_revenue
SET addon_entitlements = total_entitlements
WHERE addon_entitlements IS NULL;
