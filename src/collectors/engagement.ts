/**
 * Engagement collector — middle layer.
 *
 * Active users, growth accounting (new/retained/resurrected × timeframe),
 * avg time per user/session, retention cohorts. Heavy use of combobox
 * switches (`setComboboxByText`) to cycle through KPI variants.
 *
 * Reset-on-empty applied at the wrapper level via `withResetOnEmpty`.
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
  setComboboxByText,
  scrapeChartKpi,
  downloadButton,
  humanScrollIntoView,
  waitAfterInput,
  slug,
} from '@scraper/analyticsCsvClient';

export async function downloadEngagementCsvs(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const isMonthly = getAnalyticsDateRange(dateRange).periodDays >= 28;
  return withResetOnEmpty<PanelDownloadResult>({
    page, product, panel: 'user-engagement', dateRange,
    contextLabel: 'engagement',
    attempt: () => downloadEngagementCsvsAttempt(page, product, dateRange),
    isEmpty: r => !isMonthly && !r.downloads.some(d => (d.content ?? '').trim().length > 0),
  });
}

async function downloadEngagementCsvsAttempt(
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
  await openAnalyticsPanel(page, product, 'user-engagement', dateRange);

  // Active users — KPI + CSV
  const kpiActiveUsers = await scrapeChartKpi(page, 0, 'engagement_kpi_active_users');
  if (kpiActiveUsers) kpis.push(kpiActiveUsers);
  await maybeDownload(0, 'engagement_active_users_daily');

  // Growth accounting — KPI changes with each dropdown combo
  try {
    await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'New users');
    const kpiNewUsers = await scrapeChartKpi(page, 1, 'engagement_kpi_growth_new_users');
    if (kpiNewUsers) kpis.push(kpiNewUsers);
    await maybeDownload(1, 'engagement_growth_new_users_previous_30_days');
  } catch (e) { logger.warn(`[engagement] Growth new-users combo failed: ${e instanceof Error ? e.message : e}`); }

  for (const timeframe of ['Previous 7 days', 'Previous 30 days']) {
    try {
      await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Retained users');
      await setComboboxByText(page, /Previous 7 days|Previous 30 days/, timeframe);
      const kpi = await scrapeChartKpi(page, 1, `engagement_kpi_growth_retained_${slug(timeframe)}`);
      if (kpi) kpis.push(kpi);
      await maybeDownload(1, `engagement_growth_retained_users_${slug(timeframe)}`);
    } catch (e) { logger.warn(`[engagement] Growth retained ${timeframe} combo failed: ${e instanceof Error ? e.message : e}`); }
  }

  for (const timeframe of ['Previous 7 days', 'Previous 30 days']) {
    try {
      await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Resurrected users');
      await setComboboxByText(page, /Previous 7 days|Previous 30 days/, timeframe);
      const kpi = await scrapeChartKpi(page, 1, `engagement_kpi_growth_resurrected_${slug(timeframe)}`);
      if (kpi) kpis.push(kpi);
      await maybeDownload(1, `engagement_growth_resurrected_users_${slug(timeframe)}`);
    } catch (e) { logger.warn(`[engagement] Growth resurrected ${timeframe} combo failed: ${e instanceof Error ? e.message : e}`); }
  }

  // Avg time per user — KPI + CSV
  const kpiTimeUser = await scrapeChartKpi(page, 2, 'engagement_kpi_avg_time_per_user');
  if (kpiTimeUser) kpis.push(kpiTimeUser);
  await maybeDownload(2, 'engagement_average_time_spent_per_user');

  // Avg time per session — KPI + CSV
  const kpiTimeSession = await scrapeChartKpi(page, 3, 'engagement_kpi_avg_time_per_session');
  if (kpiTimeSession) kpis.push(kpiTimeSession);
  await maybeDownload(3, 'engagement_average_time_spent_per_session');

  // Retention block: download-only (no KPI). Monthly skips entirely.
  if (!isMonthly) {
    const retentionHeading = page.getByText('Retention', { exact: true }).first();
    if (await retentionHeading.count()) {
      await humanScrollIntoView(page, retentionHeading, 'Retention section');
    }

    for (const cohort of ['Weekly', 'Monthly']) {
      for (const timeframe of ['Seven days', 'Thirty days']) {
        try {
          await setComboboxByText(page, /Weekly|Monthly/, cohort);
          await waitAfterInput(page, `retention cohort ${cohort}`);
          await setComboboxByText(page, /Seven days|Thirty days/, timeframe);
          await waitAfterInput(page, `retention timeframe ${timeframe}`);
          await downloadButton(page, 4, `engagement_retention_${slug(cohort)}_${slug(timeframe)}`, downloads, sd);
        } catch (e) { logger.warn(`[engagement] Retention ${cohort}/${timeframe} combo failed: ${e instanceof Error ? e.message : e}`); }
      }
    }
  }

  return { downloads, kpis };
}
