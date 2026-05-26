/**
 * Add-on content collector — middle layer.
 *
 * Iterates time-series tabs (Entitlements / Bundles / First-time vs recurring
 * / ARPU / ARPPU), captures KPI per tab + downloads the per-tab CSV. Plus
 * entitlement sources table + add-on items table.
 *
 * Reset-on-empty applied at the wrapper level via `withResetOnEmpty`.
 */

import type { Page } from 'playwright';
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
  slug,
} from '@scraper/analyticsCsvClient';

export async function downloadAddonContentCsvs(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const isMonthly = getAnalyticsDateRange(dateRange).periodDays >= 28;
  return withResetOnEmpty<PanelDownloadResult>({
    page, product, panel: 'add-on-content', dateRange,
    contextLabel: 'addon_content',
    attempt: () => downloadAddonContentCsvsAttempt(page, product, dateRange),
    isEmpty: r => !isMonthly && !r.downloads.some(d => (d.content ?? '').trim().length > 0),
  });
}

async function downloadAddonContentCsvsAttempt(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const downloads: CsvDownload[] = [];
  const kpis: ChartKpi[] = [];
  const range = getAnalyticsDateRange(dateRange);
  const sd = range.snapshotDate;
  const isMonthly = range.periodDays >= 28;
  const maybeDownload = isMonthly
    ? async (_i: number, _label: string) => undefined
    : (i: number, label: string) => downloadButton(page, i, label, downloads, sd);
  await openAnalyticsPanel(page, product, 'add-on-content', dateRange);

  for (const tab of ['Entitlements', 'Bundles', 'First-time vs recurring', 'ARPU', 'ARPPU']) {
    await clickTab(page, tab);
    const kpi = await scrapeChartKpi(page, 0, `addon_kpi_${slug(tab)}`);
    if (kpi) kpis.push(kpi);
    await maybeDownload(0, `addon_time_series_${slug(tab)}`);
  }

  await maybeDownload(1, 'addon_entitlement_sources');
  await maybeDownload(2, 'addon_items');
  return { downloads, kpis };
}
