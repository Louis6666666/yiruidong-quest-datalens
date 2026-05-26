-- Per-product scraper behavior flags (JSON).
-- skip_addon_content: true → skip addon_content panel entirely (paid products with no DLC).
ALTER TABLE products ADD COLUMN scraper_flags TEXT;

-- Paid products confirmed to have no DLC/IAP panel.
UPDATE products SET scraper_flags = '{"skip_addon_content":true}' WHERE id IN (
  '5570284493072465',  -- BOXING FITNESS
  '8921525787889402',  -- Horror Nights
  '8790343097672718'   -- Room Escape
);
