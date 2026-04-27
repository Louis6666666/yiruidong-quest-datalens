-- 009_paid_product.sql
-- Add product_type field and paid-product-specific columns

-- Product type: free_iap (default, e.g. Lethal Animal), paid (e.g. Pixel Dungeon), free_referral (planned)
ALTER TABLE products ADD COLUMN product_type TEXT NOT NULL DEFAULT 'free_iap';

-- Overview: paid products have copies sold and app sales revenue
ALTER TABLE panel_overview ADD COLUMN lifetime_copies_sold INTEGER;
ALTER TABLE panel_overview ADD COLUMN lifetime_app_sales_revenue REAL;
ALTER TABLE panel_overview ADD COLUMN ts_copies_sold TEXT;          -- JSON [{date, value}]
ALTER TABLE panel_overview ADD COLUMN ts_app_sales_revenue TEXT;    -- JSON [{date, value}]

-- Revenue: paid products have app sales time series, copies sold, refunds by reason
-- NOTE: app_sales_revenue (scalar) already exists from migration 002
ALTER TABLE panel_revenue ADD COLUMN ts_app_sales_revenue TEXT;     -- JSON [{date, value}]
ALTER TABLE panel_revenue ADD COLUMN ts_copies_sold TEXT;           -- JSON [{date, value}]
ALTER TABLE panel_revenue ADD COLUMN ts_refunds_by_reason TEXT;     -- JSON [{date, reason, count}]
