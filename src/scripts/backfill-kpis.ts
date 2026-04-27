/**
 * Backfill KPIs only — opens analytics pages and scrapes DOM KPI values
 * without downloading CSV files. Updates the kpis column in panel tables.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/backfill-kpis.ts
 */

import { CookieManager } from '@scraper/cookieManager';
import { getBrowserContext, newPage, closeBrowser } from '@scraper/browser';
import {
  openAnalyticsPanel,
  scrapeChartKpi,
  clickTab,
  setComboboxByText,
  getAnalyticsDateRange,
} from '@scraper/analyticsCsvClient';
import { ProductModel } from '@models/productModel';
import { getDb } from '@config/database';
import { logger } from '@config/logger';
import type { PanelKpi } from '../types/panels';

type PanelName = 'engagement' | 'addon_content' | 'revenue';

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

const PANEL_TABLE: Record<PanelName, string> = {
  engagement: 'panel_engagement',
  addon_content: 'panel_addon_content',
  revenue: 'panel_revenue',
};

async function scrapeEngagementKpis(page: import('playwright').Page): Promise<PanelKpi[]> {
  const kpis: PanelKpi[] = [];

  const k0 = await scrapeChartKpi(page, 0, 'engagement_kpi_active_users');
  if (k0) kpis.push(k0);

  try {
    await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'New users');
    const k = await scrapeChartKpi(page, 1, 'engagement_kpi_growth_new_users');
    if (k) kpis.push(k);
  } catch {}

  for (const timeframe of ['Previous 7 days', 'Previous 30 days']) {
    try {
      await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Retained users');
      await setComboboxByText(page, /Previous 7 days|Previous 30 days/, timeframe);
      const k = await scrapeChartKpi(page, 1, `engagement_kpi_growth_retained_${slug(timeframe)}`);
      if (k) kpis.push(k);
    } catch {}
  }

  for (const timeframe of ['Previous 7 days', 'Previous 30 days']) {
    try {
      await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Resurrected users');
      await setComboboxByText(page, /Previous 7 days|Previous 30 days/, timeframe);
      const k = await scrapeChartKpi(page, 1, `engagement_kpi_growth_resurrected_${slug(timeframe)}`);
      if (k) kpis.push(k);
    } catch {}
  }

  const k2 = await scrapeChartKpi(page, 2, 'engagement_kpi_avg_time_per_user');
  if (k2) kpis.push(k2);
  const k3 = await scrapeChartKpi(page, 3, 'engagement_kpi_avg_time_per_session');
  if (k3) kpis.push(k3);

  return kpis;
}

async function scrapeRevenueKpis(page: import('playwright').Page, productType: string): Promise<PanelKpi[]> {
  const kpis: PanelKpi[] = [];

  if (productType === 'paid') {
    // Paid layout: 0=Total revenue, 1=App sales, 2=App entitlements, 3=Addon revenue, 5=Refunds
    const k0 = await scrapeChartKpi(page, 0, 'revenue_total_revenue');
    if (k0) kpis.push(k0);
    const k1 = await scrapeChartKpi(page, 1, 'revenue_app_sales_revenue');
    if (k1) kpis.push(k1);

    try {
      await clickTab(page, 'Copies sold');
      const kCopies = await scrapeChartKpi(page, 1, 'revenue_copies_sold');
      if (kCopies) kpis.push(kCopies);
      await clickTab(page, 'Revenue (USD)');
    } catch {}

    const k2 = await scrapeChartKpi(page, 2, 'revenue_app_entitlements');
    if (k2) kpis.push(k2);
    const k3 = await scrapeChartKpi(page, 3, 'revenue_addon_revenue_usd');
    if (k3) kpis.push(k3);

    try {
      await clickTab(page, 'Entitlements');
      const kAddonEnt = await scrapeChartKpi(page, 3, 'revenue_addon_entitlements');
      if (kAddonEnt) kpis.push(kAddonEnt);
    } catch {}

    const k5 = await scrapeChartKpi(page, 5, 'revenue_refunds');
    if (k5) kpis.push(k5);
  } else {
    // Free IAP layout: 0=Total revenue, 1=App entitlements, 2=Addon revenue
    const k0 = await scrapeChartKpi(page, 0, 'revenue_total_revenue');
    if (k0) kpis.push(k0);
    const k1 = await scrapeChartKpi(page, 1, 'revenue_app_entitlements');
    if (k1) kpis.push(k1);
    const k2 = await scrapeChartKpi(page, 2, 'revenue_addon_revenue_usd');
    if (k2) kpis.push(k2);

    try {
      await clickTab(page, 'Entitlements');
      const kAddonEnt = await scrapeChartKpi(page, 2, 'revenue_addon_entitlements');
      if (kAddonEnt) kpis.push(kAddonEnt);
    } catch {}
  }

  return kpis;
}

async function scrapeAddonKpis(page: import('playwright').Page): Promise<PanelKpi[]> {
  const kpis: PanelKpi[] = [];
  for (const tab of ['Entitlements', 'Bundles', 'First-time vs recurring', 'ARPU', 'ARPPU']) {
    try {
      await clickTab(page, tab);
      const k = await scrapeChartKpi(page, 0, `addon_kpi_${slug(tab)}`);
      if (k) kpis.push(k);
    } catch {}
  }
  return kpis;
}

async function main() {
  const db = getDb();

  // Find snapshots with missing KPIs
  const panels: PanelName[] = ['engagement', 'addon_content', 'revenue'];
  const products = ProductModel.findAll();

  const tasks: { product_id: string; panel: PanelName; snapshot_date: string }[] = [];
  for (const panel of panels) {
    const table = PANEL_TABLE[panel];
    for (const product of products) {
      // Skip addon_content and revenue for free_referral
      if ((panel === 'addon_content' || panel === 'revenue') && product.product_type === 'free_referral') continue;

      const rows = db.prepare(
        `SELECT snapshot_date FROM ${table} WHERE product_id=? AND (kpis IS NULL OR kpis='') ORDER BY snapshot_date`
      ).all(product.id) as { snapshot_date: string }[];

      for (const row of rows) {
        tasks.push({ product_id: product.id, panel, snapshot_date: row.snapshot_date });
      }
    }
  }

  if (tasks.length === 0) {
    logger.info('All KPIs are already populated, nothing to backfill');
    return;
  }

  logger.info(`Found ${tasks.length} snapshots with missing KPIs`);

  const cookies = CookieManager.load();
  if (!cookies) { logger.error('No cookies'); return; }
  const ctx = await getBrowserContext(cookies as any);
  const page = await newPage(ctx);

  let done = 0;
  for (const task of tasks) {
    const product = ProductModel.findById(task.product_id);
    if (!product) continue;

    // Compute date range for this snapshot
    const endDate = new Date(task.snapshot_date);
    const startDate = new Date(endDate);
    startDate.setDate(startDate.getDate() - 6);
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    const dateRange = { startDate: fmt(startDate), endDate: fmt(endDate) };

    try {
      let kpis: PanelKpi[] = [];
      if (task.panel === 'engagement') {
        await openAnalyticsPanel(page, product, 'user-engagement', dateRange);
        await page.waitForTimeout(2000);
        kpis = await scrapeEngagementKpis(page);
      } else if (task.panel === 'addon_content') {
        await openAnalyticsPanel(page, product, 'add-on-content', dateRange);
        await page.waitForTimeout(2000);
        kpis = await scrapeAddonKpis(page);
      } else if (task.panel === 'revenue') {
        await openAnalyticsPanel(page, product, 'revenue', dateRange);
        await page.waitForTimeout(2000);
        kpis = await scrapeRevenueKpis(page, product.product_type);
      }

      if (kpis.length > 0) {
        const table = PANEL_TABLE[task.panel];
        db.prepare(`UPDATE ${table} SET kpis=? WHERE product_id=? AND snapshot_date=?`)
          .run(JSON.stringify(kpis), task.product_id, task.snapshot_date);
        logger.info(`[${++done}/${tasks.length}] ${product.name} ${task.panel} ${task.snapshot_date}: ${kpis.length} KPIs saved`);
      } else {
        logger.warn(`[${++done}/${tasks.length}] ${product.name} ${task.panel} ${task.snapshot_date}: no KPIs found`);
      }
    } catch (err) {
      logger.error(`[${++done}/${tasks.length}] ${product.name} ${task.panel} ${task.snapshot_date} failed: ${err instanceof Error ? err.message : err}`);
    }

    await page.waitForTimeout(2000);
  }

  await page.close();
  await closeBrowser();
  logger.info(`KPI backfill complete: ${done} snapshots processed`);
}

main().catch(err => {
  logger.error('KPI backfill failed', err);
  process.exit(1);
});
