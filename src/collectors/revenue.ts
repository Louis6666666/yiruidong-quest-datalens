/**
 * Revenue collector — middle layer.
 *
 * Handles revenue panel: KPI cards + per-section CSV downloads. Layout
 * differs by product_type (paid has extra "App sales" / "Refunds" sections;
 * free_iap has only the original 5 sections). Reset-on-empty applied at the
 * wrapper level via `withResetOnEmpty`.
 *
 * Future iteration of revenue-specific scraping logic should land here.
 */

import type { Page } from 'playwright';
import { logger } from '@config/logger';
import { withResetOnEmpty } from '@meta/elements/resetByNavigation';
import { getAnalyticsDateRange, type AnalyticsDateRangeInput } from '@meta/urls';
import type { Product } from '../types/panels';
import {
  type CsvDownload,
  type ChartKpi,
  type PanelDownloadResult,
  openAnalyticsPanel,
  clickTab,
  scrapeChartKpi,
  downloadButton,
} from '@scraper/analyticsCsvClient';

export async function downloadRevenueCsvs(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const isMonthly = getAnalyticsDateRange(dateRange).periodDays >= 28;
  return withResetOnEmpty<PanelDownloadResult>({
    page, product, panel: 'revenue', dateRange,
    contextLabel: 'revenue',
    attempt: () => downloadRevenueCsvsAttempt(page, product, dateRange),
    isEmpty: r => !isMonthly && !r.downloads.some(d => (d.content ?? '').trim().length > 0),
  });
}

async function downloadRevenueCsvsAttempt(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const downloads: CsvDownload[] = [];
  const kpis: ChartKpi[] = [];
  const range = getAnalyticsDateRange(dateRange);
  const sd = range.snapshotDate;
  const isMonthly = range.periodDays >= 28;
  // Monthly mode used to skip CSV downloads entirely (per memory
  // feedback_monthly_no_csv) but Meta's monthly revenue page DOES expose
  // CSV buttons — some return per-day data (redundant with weekly daily
  // CSVs) and some carry the addon_items + refunds_by_reason pies that
  // have NO daily dimension. We need the pies for cross-month aggregation,
  // so download all available CSV buttons in both modes. mapRevenueCsv
  // uses content-sniffing (findByHeader) to demux the 2 pies regardless of
  // which button index they live under in any given month's page layout.
  const maybeDownload = (i: number, label: string) => downloadButton(page, i, label, downloads, sd);
  await openAnalyticsPanel(page, product, 'revenue', dateRange);

  const isPaid = product.product_type === 'paid';
  const buttonCount = await page.locator('[role=button]:has-text("Download CSV")').count();
  logger.info(`[revenue] ${product.name}: ${buttonCount} download buttons found (isPaid=${isPaid}, isMonthly=${isMonthly})`);

  if (isPaid) {
    // Paid layout: Total revenue, App sales (Revenue/Copies tabs), App entitlements,
    //              Add-on (Revenue/Entitlements tabs), Add-on items, Refunds, Refunds by reason
    const kpiTotalRevenue = await scrapeChartKpi(page, 0, 'revenue_total_revenue');
    if (kpiTotalRevenue) kpis.push(kpiTotalRevenue);
    await maybeDownload(0, 'revenue_total_revenue');

    const kpiAppSales = await scrapeChartKpi(page, 1, 'revenue_app_sales_revenue');
    if (kpiAppSales) kpis.push(kpiAppSales);
    await maybeDownload(1, 'revenue_app_sales_revenue');

    await clickTab(page, 'Copies sold');
    const kpiCopies = await scrapeChartKpi(page, 1, 'revenue_copies_sold');
    if (kpiCopies) kpis.push(kpiCopies);
    await maybeDownload(1, 'revenue_copies_sold');

    await clickTab(page, 'Revenue (USD)');

    const kpiAppEnt = await scrapeChartKpi(page, 2, 'revenue_app_entitlements');
    if (kpiAppEnt) kpis.push(kpiAppEnt);
    await maybeDownload(2, 'revenue_app_entitlements');

    const kpiAddonUsd = await scrapeChartKpi(page, 3, 'revenue_addon_revenue_usd');
    if (kpiAddonUsd) kpis.push(kpiAddonUsd);
    await maybeDownload(3, 'revenue_addon_revenue_usd');

    await clickTab(page, 'Entitlements');
    const kpiAddonEnt = await scrapeChartKpi(page, 3, 'revenue_addon_entitlements');
    if (kpiAddonEnt) kpis.push(kpiAddonEnt);
    await maybeDownload(3, 'revenue_addon_entitlements');

    await maybeDownload(4, 'revenue_addon_items');

    const kpiRefunds = await scrapeChartKpi(page, 5, 'revenue_refunds');
    if (kpiRefunds) kpis.push(kpiRefunds);
    await maybeDownload(5, 'revenue_refunds');

    await maybeDownload(6, 'revenue_refunds_by_reason');
  } else {
    // free_iap layout: Total revenue, App entitlements, Add-on (Revenue/Entitlements tabs), Add-on items
    const kpiTotalRevenue = await scrapeChartKpi(page, 0, 'revenue_total_revenue');
    if (kpiTotalRevenue) kpis.push(kpiTotalRevenue);
    await maybeDownload(0, 'revenue_total_revenue');

    const kpiAppEnt = await scrapeChartKpi(page, 1, 'revenue_app_entitlements');
    if (kpiAppEnt) kpis.push(kpiAppEnt);
    await maybeDownload(1, 'revenue_app_entitlements');

    const kpiAddonUsd = await scrapeChartKpi(page, 2, 'revenue_addon_revenue_usd');
    if (kpiAddonUsd) kpis.push(kpiAddonUsd);
    await maybeDownload(2, 'revenue_addon_revenue_usd');

    await clickTab(page, 'Entitlements');
    const kpiAddonEnt = await scrapeChartKpi(page, 2, 'revenue_addon_entitlements');
    if (kpiAddonEnt) kpis.push(kpiAddonEnt);
    await maybeDownload(2, 'revenue_addon_entitlements');

    await maybeDownload(3, 'revenue_addon_items');
  }

  // Monthly-mode filter (TEMPORARILY DISABLED for 2026-05-22 verification):
  // For now keep ALL CSVs so we can read revenue_total_revenue (which has a
  // Date column) and verify Meta is actually serving the target month and not
  // a "Last 28 days" fallback. Re-enable the pie-only filter once date
  // accuracy is confirmed.
  if (false && isMonthly) {
    const before = downloads.length;
    for (let i = downloads.length - 1; i >= 0; i -= 1) {
      const firstLine = ((downloads[i].content || '').split(/\r?\n/)[0] || '').toLowerCase();
      const isAddonItems       = firstLine.includes('add-on content item') && firstLine.includes('revenue (usd)') && !firstLine.includes('date');
      const isRefundsByReason  = firstLine.includes('refund reason')        && firstLine.includes('revenue lost');
      if (!isAddonItems && !isRefundsByReason) downloads.splice(i, 1);
    }
    if (before !== downloads.length) {
      logger.info(`[revenue] monthly-mode filter: kept ${downloads.length}/${before} CSVs (pies only)`);
    }
  }

  return { downloads, kpis };
}
