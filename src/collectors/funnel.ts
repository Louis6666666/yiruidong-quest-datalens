/**
 * Funnel collector — middle layer.
 *
 * Handles funnel panel data collection: opens the funnel page, switches the
 * attribution dropdown (last-touch surface / event surface), downloads the
 * per-tab CSVs, and on monthly snapshots reads KPI values from the DOM.
 *
 * Reset-on-empty is provided by the shared `withResetOnEmpty` helper; the
 * actual element-level primitives (openAnalyticsPanel / setComboboxByText /
 * clickTab / downloadButton) live in src/scraper/analyticsCsvClient.ts.
 *
 * Future iteration of funnel-specific scraping logic should land here.
 */

import type { Page } from 'playwright';
import { env } from '@config/env';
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
  setComboboxByText,
  downloadButton,
  waitAfterInput,
  slug,
} from '@scraper/analyticsCsvClient';

export type FunnelAttribution = 'last-touch surface' | 'event surface';

/** Cap on waiting for a graphql/networkidle signal that may never fire. */
const SIGNAL_WAIT_CAP_MS = 5_000;

export async function downloadFunnelCsvs(
  page: Page,
  product: Product,
  options: {
    dateRange?: AnalyticsDateRangeInput;
    attribution?: FunnelAttribution;
  } = {},
): Promise<PanelDownloadResult> {
  const isMonthly = getAnalyticsDateRange(options.dateRange).periodDays >= 28;
  const attribution = options.attribution ?? 'last-touch surface';
  return withResetOnEmpty<PanelDownloadResult>({
    page, product, panel: 'funnel', dateRange: options.dateRange,
    contextLabel: `funnel/${attribution}`,
    attempt: () => downloadFunnelCsvsAttempt(page, product, options),
    isEmpty: r => !isMonthly && !r.downloads.some(d => (d.content ?? '').trim().length > 0),
  });
}

async function downloadFunnelCsvsAttempt(
  page: Page,
  product: Product,
  options: {
    dateRange?: AnalyticsDateRangeInput;
    attribution?: FunnelAttribution;
  } = {},
): Promise<PanelDownloadResult> {
  const downloads: CsvDownload[] = [];
  const kpis: ChartKpi[] = [];
  const attribution = options.attribution ?? 'last-touch surface';
  const range = getAnalyticsDateRange(options.dateRange);
  const sd = range.snapshotDate;
  const isMonthly = range.periodDays >= 28;

  if (isMonthly && attribution === 'last-touch surface') {
    logger.info(`[funnel] monthly last-touch deferred per operator policy; skipping ${product.id} ${range.startDate}..${range.endDate}`);
    return { downloads, kpis };
  }

  await openAnalyticsPanel(page, product, 'funnel', options.dateRange);
  logger.info(`[funnel] entering setFunnelAttribution for ${product.id} ${range.startDate}..${range.endDate} attribution=${attribution}`);
  const chartRefreshed = await setFunnelAttribution(page, attribution);
  logger.info(`[funnel] setFunnelAttribution returned chartRefreshed=${chartRefreshed} for ${product.id} ${range.startDate}..${range.endDate} attribution=${attribution}`);

  if (!chartRefreshed && !isMonthly) {
    logger.warn(`[funnel] skipping download phase for ${product.id} ${range.startDate}..${range.endDate} attribution=${attribution} — chart did not refresh (no graphql response)`);
    return { downloads, kpis };
  }
  if (!chartRefreshed && isMonthly) {
    logger.info(`[funnel] proceeding with monthly DOM scrape despite chartRefreshed=false (combobox may have been a no-op)`);
  }
  logger.info(`[funnel] starting ${isMonthly ? 'KPI scrape' : 'CSV download'} phase for ${product.id} ${range.startDate}..${range.endDate} attribution=${attribution}`);

  const maybeDownload = isMonthly
    ? async (_i: number, _label: string) => undefined
    : (i: number, label: string) => downloadButton(page, i, label, downloads, sd);

  for (const name of ['Totals', 'Events', 'Surface totals']) {
    if (await clickTab(page, name)) break;
  }
  await maybeDownload(1, 'funnel_events_by_surface_totals');
  await clickTab(page, 'Conversion rates');
  await maybeDownload(1, 'funnel_events_by_surface_conversion_rates');

  if (isMonthly) {
    const funnelTotals = await page.evaluate(() => {
      const big: { value: string; numeric: number; top: number }[] = [];
      const candidates = document.querySelectorAll('*');
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i] as HTMLElement;
        const fs = parseFloat(window.getComputedStyle(el).fontSize) || 0;
        if (fs < 28) continue;
        const direct = Array.from(el.childNodes)
          .filter(n => n.nodeType === Node.TEXT_NODE)
          .map(n => (n.textContent ?? '').trim())
          .join('');
        if (!direct) continue;
        if (!/^[\d]{1,3}(,[\d]{3})+$/.test(direct)) continue;
        const numeric = parseInt(direct.replace(/,/g, ''), 10);
        if (!Number.isFinite(numeric)) continue;
        big.push({ value: direct, numeric, top: el.getBoundingClientRect().top });
      }
      big.sort((a, b) => a.top - b.top);
      const out: { value: string; numeric: number }[] = [];
      for (const item of big) {
        if (out.length && out[out.length - 1].value === item.value && Math.abs((out[out.length - 1] as any).top - item.top) < 5) continue;
        out.push({ value: item.value, numeric: item.numeric });
      }
      return out.slice(0, 4);
    }).catch(() => [] as { value: string; numeric: number }[]);

    const labels = ['funnel_kpi_reach', 'funnel_kpi_clicks', 'funnel_kpi_conversions', 'funnel_kpi_app_adds_to_wishlist'];
    for (let i = 0; i < funnelTotals.length && i < labels.length; i++) {
      const v = funnelTotals[i];
      kpis.push({ label: labels[i], value: v.value, numeric: v.numeric });
      logger.info(`[kpi] "${labels[i]}": ${v.value} (${v.numeric})`);
    }
  }

  if (!isMonthly) {
    for (const tab of ['Reach', 'Clicks', 'Conversions', 'App adds to wishlist']) {
      await clickTab(page, tab);
      await maybeDownload(2, `funnel_time_series_${slug(tab)}`);
    }
  }

  if (!isMonthly) {
    await clickTab(page, 'Funnel Steps from Unique Clicks');
    await maybeDownload(3, 'funnel_conversion_time_series_unique_clicks');
    await clickTab(page, 'Conversions from Wishlist in Last 90 Days');
    await maybeDownload(3, 'funnel_conversion_time_series_wishlist_90d');

    await maybeDownload(4, 'funnel_wishlist_time_series');
  }
  return { downloads, kpis };
}

/**
 * Switch the funnel attribution combobox (Last-touch surface vs Event surface).
 * @returns true if a graphql response arrived (chart data refreshed for the
 *          new attribution); false if the 5s race timed out without one.
 *          Caller can use this signal to skip the download phase early.
 */
export async function setFunnelAttribution(
  page: Page,
  attribution: FunnelAttribution,
): Promise<boolean> {
  const label = attribution === 'event surface' ? 'Event surface' : 'Last-touch surface';

  // Short-circuit: if the combobox already shows the target attribution, the
  // chart was last refreshed by whatever ran before this call. Don't click
  // (would no-op and burn the graphql wait).
  try {
    const currentCombobox = page.locator('[role=combobox]:visible')
      .filter({ hasText: /Last-touch surface|Event surface|Attribution/i })
      .first();
    if (await currentCombobox.count()) {
      const currentText = ((await currentCombobox.textContent({ timeout: 2000 })) ?? '').trim();
      if (currentText.includes(label)) {
        logger.info(`[analytics] funnel attribution already on ${label}; skipping combobox click (trust prior step's graphql)`);
        return true;
      }
    }
  } catch (err) {
    logger.warn(`[analytics] funnel attribution pre-check threw, falling through: ${err instanceof Error ? err.message : err}`);
  }

  let graphqlArrived = false;
  const waitForGql = page.waitForResponse(
    response => response.url().includes('graphql'),
    { timeout: env.SCRAPER_TIMEOUT_MS },
  ).then(() => { graphqlArrived = true; }).catch((err) => {
    logger.warn(`[analytics] graphql response did not arrive after attribution → ${label}: ${err instanceof Error ? err.message : err}`);
  });

  await setComboboxByText(page, /Last-touch surface|Event surface|Attribution/i, label);

  await Promise.race([
    waitForGql,
    new Promise<void>(resolve => setTimeout(resolve, SIGNAL_WAIT_CAP_MS)),
  ]);
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch((err) => {
    logger.warn(`[analytics] networkidle did not fire after attribution → ${label}: ${err instanceof Error ? err.message : err}`);
  });
  await waitAfterInput(page, `attribution → ${label}`);
  return graphqlArrived;
}
