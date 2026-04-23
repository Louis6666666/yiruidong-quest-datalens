-- Add KPI column to panels that scrape KPI values from chart DOM
ALTER TABLE panel_revenue ADD COLUMN kpis TEXT;
ALTER TABLE panel_addon_content ADD COLUMN kpis TEXT;
ALTER TABLE panel_engagement ADD COLUMN kpis TEXT;
