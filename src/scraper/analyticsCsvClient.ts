import fs from 'fs';
import path from 'path';
import type { Page } from 'playwright';
import { env } from '@config/env';
import { logger } from '@config/logger';
import type { Product } from '../types/panels';

export interface CsvDownload {
  label: string;
  filename: string;
  filepath: string;
  content: string;
  header?: string;
}

/** KPI value scraped from a chart section's DOM */
export interface ChartKpi {
  label: string;
  value: string;
  numeric?: number;
}

/** Result from a panel download: CSVs + KPI values */
export interface PanelDownloadResult {
  downloads: CsvDownload[];
  kpis: ChartKpi[];
}

export interface AnalyticsDateRange {
  /** Inclusive start date, YYYY-MM-DD. */
  startDate: string;
  /** Inclusive end date, YYYY-MM-DD. */
  endDate: string;
  /** Meta Analytics uses an exclusive end query date. */
  endExclusiveDate: string;
  /** Snapshot date stored in panel tables. */
  snapshotDate: string;
  periodDays: number;
}

export interface AnalyticsDateRangeInput {
  startDate?: string;
  endDate?: string;
}

export type FunnelAttribution = 'last-touch surface' | 'event surface';

type PanelPath = 'funnel' | 'revenue' | 'add-on-content' | 'user-engagement';

export async function openAnalyticsPanel(
  page: Page,
  product: Product,
  panel: PanelPath,
  dateRange?: AnalyticsDateRangeInput,
): Promise<void> {
  const url = getAnalyticsPanelUrl(product.id, panel, dateRange);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(8000);
}

export function getAnalyticsPanelUrl(
  productId: string,
  panel?: PanelPath,
  dateRange?: AnalyticsDateRangeInput,
): string {
  const base = `https://developers.meta.com/horizon/manage/applications/${encodeURIComponent(productId)}/analytics`;
  const path = panel ? `${base}/${panel}/` : `${base}/`;
  const range = getAnalyticsDateRange(dateRange);
  const params = new URLSearchParams({
    start: range.startDate,
    end: range.endExclusiveDate,
    preset: 'custom',
  });
  return `${path}?${params.toString()}`;
}

export function getAnalyticsDateRange(
  dateRange?: AnalyticsDateRangeInput,
  now = new Date(),
): AnalyticsDateRange {
  const configuredStart = dateRange?.startDate ?? env.SCRAPER_START_DATE;
  const configuredEnd = dateRange?.endDate ?? env.SCRAPER_END_DATE;

  if (configuredStart && configuredEnd) {
    const start = parseLocalDate(configuredStart);
    const end = parseLocalDate(configuredEnd);
    if (!start || !end || end < start) {
      throw new Error(`Invalid analytics date range: ${configuredStart} to ${configuredEnd}`);
    }

    return {
      startDate: formatDate(start),
      endDate: formatDate(end),
      endExclusiveDate: formatDate(addDays(end, 1)),
      snapshotDate: formatDate(end),
      periodDays: diffDays(start, end) + 1,
    };
  }

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysSinceMonday = (today.getDay() + 6) % 7;
  const thisWeekMonday = addDays(today, -daysSinceMonday);
  const previousMonday = addDays(thisWeekMonday, -7);
  const previousSunday = addDays(thisWeekMonday, -1);

  return {
    startDate: formatDate(previousMonday),
    endDate: formatDate(previousSunday),
    endExclusiveDate: formatDate(thisWeekMonday),
    snapshotDate: formatDate(previousSunday),
    periodDays: 7,
  };
}

export async function downloadFunnelCsvs(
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
  await openAnalyticsPanel(page, product, 'funnel', options.dateRange);
  await setFunnelAttribution(page, attribution);

  // Funnel conversion CSVs (app_funnel_steps / reach_to_conversion) are redundant —
  // surface_totals "All" row contains the same data plus wishlist column.
  await downloadButton(page, 1, 'funnel_events_by_surface_totals', downloads, sd);
  await clickTab(page, 'Conversion rates');
  await downloadButton(page, 1, 'funnel_events_by_surface_conversion_rates', downloads, sd);

  for (const tab of ['Reach', 'Clicks', 'Conversions', 'App adds to wishlist']) {
    await clickTab(page, tab);
    await downloadButton(page, 2, `funnel_time_series_${slug(tab)}`, downloads, sd);
  }

  await clickTab(page, 'Funnel Steps from Unique Clicks');
  await downloadButton(page, 3, 'funnel_conversion_time_series_unique_clicks', downloads, sd);
  await clickTab(page, 'Conversions from Wishlist in Last 90 Days');
  await downloadButton(page, 3, 'funnel_conversion_time_series_wishlist_90d', downloads, sd);

  await downloadButton(page, 4, 'funnel_wishlist_time_series', downloads, sd);
  return { downloads, kpis };
}

export async function downloadRevenueCsvs(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const downloads: CsvDownload[] = [];
  const kpis: ChartKpi[] = [];
  const range = getAnalyticsDateRange(dateRange);
  const sd = range.snapshotDate;
  await openAnalyticsPanel(page, product, 'revenue', dateRange);

  const isPaid = product.product_type === 'paid';

  // Count download buttons to detect page layout
  const buttonCount = await page.locator('[role=button]:has-text("Download CSV")').count();
  logger.info(`[revenue] ${product.name}: ${buttonCount} download buttons found (isPaid=${isPaid})`);

  if (isPaid) {
    // Paid product layout has extra sections:
    //   0: Total revenue
    //   1: App sales revenue (Tab: Revenue USD / Copies sold) — NEW
    //   2: App entitlements
    //   3: Add-on content revenue (Tab: Revenue USD / Entitlements)
    //   4: Add-on content items
    //   5: Refunds — NEW
    //   6: Refunds by reason — NEW

    // 1. Total revenue — KPI + CSV
    const kpiTotalRevenue = await scrapeChartKpi(page, 0, 'revenue_total_revenue');
    if (kpiTotalRevenue) kpis.push(kpiTotalRevenue);
    await downloadButton(page, 0, 'revenue_total_revenue', downloads, sd);

    // 2. App sales revenue — Tab ① Revenue (USD) — KPI + CSV
    const kpiAppSales = await scrapeChartKpi(page, 1, 'revenue_app_sales_revenue');
    if (kpiAppSales) kpis.push(kpiAppSales);
    await downloadButton(page, 1, 'revenue_app_sales_revenue', downloads, sd);

    // 2. App sales revenue — Tab ② Copies sold — KPI + CSV
    await clickTab(page, 'Copies sold');
    const kpiCopies = await scrapeChartKpi(page, 1, 'revenue_copies_sold');
    if (kpiCopies) kpis.push(kpiCopies);
    await downloadButton(page, 1, 'revenue_copies_sold', downloads, sd);

    // Switch back to Revenue (USD) tab for next sections
    await clickTab(page, 'Revenue (USD)');

    // 3. App entitlements — KPI + CSV
    const kpiAppEnt = await scrapeChartKpi(page, 2, 'revenue_app_entitlements');
    if (kpiAppEnt) kpis.push(kpiAppEnt);
    await downloadButton(page, 2, 'revenue_app_entitlements', downloads, sd);

    // 4. Add-on content revenue — Tab ① Revenue (USD) — KPI + CSV
    const kpiAddonUsd = await scrapeChartKpi(page, 3, 'revenue_addon_revenue_usd');
    if (kpiAddonUsd) kpis.push(kpiAddonUsd);
    await downloadButton(page, 3, 'revenue_addon_revenue_usd', downloads, sd);

    // 4. Add-on content revenue — Tab ② Entitlements — KPI + CSV
    await clickTab(page, 'Entitlements');
    const kpiAddonEnt = await scrapeChartKpi(page, 3, 'revenue_addon_entitlements');
    if (kpiAddonEnt) kpis.push(kpiAddonEnt);
    await downloadButton(page, 3, 'revenue_addon_entitlements', downloads, sd);

    // 5. Add-on content items (table)
    await downloadButton(page, 4, 'revenue_addon_items', downloads, sd);

    // 6. Refunds — KPI + CSV
    const kpiRefunds = await scrapeChartKpi(page, 5, 'revenue_refunds');
    if (kpiRefunds) kpis.push(kpiRefunds);
    await downloadButton(page, 5, 'revenue_refunds', downloads, sd);

    // 7. Refunds by reason (table)
    await downloadButton(page, 6, 'revenue_refunds_by_reason', downloads, sd);
  } else {
    // Free (IAP) product layout — original 5 sections:
    //   0: Total revenue
    //   1: App entitlements
    //   2: Add-on content revenue (Tab: Revenue USD / Entitlements)
    //   3: Add-on content items

    // 1. Total revenue — KPI + CSV
    const kpiTotalRevenue = await scrapeChartKpi(page, 0, 'revenue_total_revenue');
    if (kpiTotalRevenue) kpis.push(kpiTotalRevenue);
    await downloadButton(page, 0, 'revenue_total_revenue', downloads, sd);

    // 2. App entitlements — KPI + CSV
    const kpiAppEnt = await scrapeChartKpi(page, 1, 'revenue_app_entitlements');
    if (kpiAppEnt) kpis.push(kpiAppEnt);
    await downloadButton(page, 1, 'revenue_app_entitlements', downloads, sd);

    // 3. Add-on content revenue — Tab ① Revenue (USD) — KPI + CSV
    const kpiAddonUsd = await scrapeChartKpi(page, 2, 'revenue_addon_revenue_usd');
    if (kpiAddonUsd) kpis.push(kpiAddonUsd);
    await downloadButton(page, 2, 'revenue_addon_revenue_usd', downloads, sd);

    // 3. Add-on content revenue — Tab ② Entitlements — KPI + CSV
    await clickTab(page, 'Entitlements');
    const kpiAddonEnt = await scrapeChartKpi(page, 2, 'revenue_addon_entitlements');
    if (kpiAddonEnt) kpis.push(kpiAddonEnt);
    await downloadButton(page, 2, 'revenue_addon_entitlements', downloads, sd);

    // 4. Add-on content revenue by item (table, no KPI)
    await downloadButton(page, 3, 'revenue_addon_items', downloads, sd);
  }

  return { downloads, kpis };
}

export async function downloadAddonContentCsvs(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const downloads: CsvDownload[] = [];
  const kpis: ChartKpi[] = [];
  const range = getAnalyticsDateRange(dateRange);
  const sd = range.snapshotDate;
  await openAnalyticsPanel(page, product, 'add-on-content', dateRange);

  // Time series tabs — each has a KPI in the top-left that changes with tab
  for (const tab of ['Entitlements', 'Bundles', 'First-time vs recurring', 'ARPU', 'ARPPU']) {
    await clickTab(page, tab);
    const kpi = await scrapeChartKpi(page, 0, `addon_kpi_${slug(tab)}`);
    if (kpi) kpis.push(kpi);
    await downloadButton(page, 0, `addon_time_series_${slug(tab)}`, downloads, sd);
  }

  await downloadButton(page, 1, 'addon_entitlement_sources', downloads, sd);
  await downloadButton(page, 2, 'addon_items', downloads, sd);
  return { downloads, kpis };
}

export async function downloadEngagementCsvs(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const downloads: CsvDownload[] = [];
  const kpis: ChartKpi[] = [];
  const range = getAnalyticsDateRange(dateRange);
  const sd = range.snapshotDate;
  await openAnalyticsPanel(page, product, 'user-engagement', dateRange);

  // Active users — KPI + CSV
  const kpiActiveUsers = await scrapeChartKpi(page, 0, 'engagement_kpi_active_users');
  if (kpiActiveUsers) kpis.push(kpiActiveUsers);
  await downloadButton(page, 0, 'engagement_active_users_daily', downloads, sd);

  // Growth accounting — KPI changes with each dropdown combo
  // Each combo wrapped in try-catch so one failure doesn't lose all KPIs
  try {
    await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'New users');
    const kpiNewUsers = await scrapeChartKpi(page, 1, 'engagement_kpi_growth_new_users');
    if (kpiNewUsers) kpis.push(kpiNewUsers);
    await downloadButton(page, 1, 'engagement_growth_new_users_previous_30_days', downloads, sd);
  } catch (e) { logger.warn(`[engagement] Growth new-users combo failed: ${e instanceof Error ? e.message : e}`); }

  for (const timeframe of ['Previous 7 days', 'Previous 30 days']) {
    try {
      await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Retained users');
      await setComboboxByText(page, /Previous 7 days|Previous 30 days/, timeframe);
      const kpi = await scrapeChartKpi(page, 1, `engagement_kpi_growth_retained_${slug(timeframe)}`);
      if (kpi) kpis.push(kpi);
      await downloadButton(page, 1, `engagement_growth_retained_users_${slug(timeframe)}`, downloads, sd);
    } catch (e) { logger.warn(`[engagement] Growth retained ${timeframe} combo failed: ${e instanceof Error ? e.message : e}`); }
  }

  for (const timeframe of ['Previous 7 days', 'Previous 30 days']) {
    try {
      await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Resurrected users');
      await setComboboxByText(page, /Previous 7 days|Previous 30 days/, timeframe);
      const kpi = await scrapeChartKpi(page, 1, `engagement_kpi_growth_resurrected_${slug(timeframe)}`);
      if (kpi) kpis.push(kpi);
      await downloadButton(page, 1, `engagement_growth_resurrected_users_${slug(timeframe)}`, downloads, sd);
    } catch (e) { logger.warn(`[engagement] Growth resurrected ${timeframe} combo failed: ${e instanceof Error ? e.message : e}`); }
  }

  // Avg time per user — KPI + CSV
  const kpiTimeUser = await scrapeChartKpi(page, 2, 'engagement_kpi_avg_time_per_user');
  if (kpiTimeUser) kpis.push(kpiTimeUser);
  await downloadButton(page, 2, 'engagement_average_time_spent_per_user', downloads, sd);

  // Avg time per session — KPI + CSV
  const kpiTimeSession = await scrapeChartKpi(page, 3, 'engagement_kpi_avg_time_per_session');
  if (kpiTimeSession) kpis.push(kpiTimeSession);
  await downloadButton(page, 3, 'engagement_average_time_spent_per_session', downloads, sd);

  // Scroll retention section into view before interacting with its comboboxes
  const retentionHeading = page.getByText('Retention', { exact: true }).first();
  if (await retentionHeading.count()) {
    await retentionHeading.scrollIntoViewIfNeeded().catch(() => undefined);
    await page.waitForTimeout(1500);
  }

  for (const cohort of ['Weekly', 'Monthly']) {
    for (const timeframe of ['Seven days', 'Thirty days']) {
      try {
        await setComboboxByText(page, /Weekly|Monthly/, cohort);
        await page.waitForTimeout(500);
        await setComboboxByText(page, /Seven days|Thirty days/, timeframe);
        await page.waitForTimeout(1500);
        await downloadButton(page, 4, `engagement_retention_${slug(cohort)}_${slug(timeframe)}`, downloads, sd);
      } catch (e) { logger.warn(`[engagement] Retention ${cohort}/${timeframe} combo failed: ${e instanceof Error ? e.message : e}`); }
    }
  }

  return { downloads, kpis };
}

export async function setFunnelAttribution(
  page: Page,
  attribution: FunnelAttribution,
): Promise<void> {
  const label = attribution === 'event surface' ? 'Event surface' : 'Last-touch surface';
  await setComboboxByText(page, /Last-touch surface|Event surface|Attribution/i, label);
}

export async function clickTab(page: Page, name: string): Promise<boolean> {
  const tab = page.getByRole('tab', { name, exact: true }).first();
  if (await tab.count() === 0) return false;
  await tab.scrollIntoViewIfNeeded().catch(() => undefined);
  await tab.click().catch(() => undefined);
  await page.waitForTimeout(1500);
  return true;
}

export async function setComboboxByText(page: Page, currentPattern: RegExp, option: string): Promise<void> {
  const combobox = page.locator('[role=combobox]:visible')
    .filter({ hasText: currentPattern })
    .first();

  await combobox.scrollIntoViewIfNeeded().catch(() => undefined);
  await combobox.click();
  await page.waitForTimeout(700);

  const target = page.getByRole('option', { name: option, exact: true }).first();
  if (await target.count()) {
    await target.click();
  } else {
    await page.getByText(option, { exact: true }).last().click();
  }

  await page.waitForTimeout(2000);
}

/**
 * Scrape the KPI value displayed in a chart section's top-left corner.
 *
 * Strategy: find the nth "Download CSV" button, walk up to its chart section
 * container, then look for the prominent KPI text (usually a large number
 * displayed above the chart).
 *
 * Meta's analytics page structure per chart section:
 *   <section>
 *     <header>  ← title + KPI number
 *     <chart>
 *     <button "Download CSV">
 *   </section>
 */
export async function scrapeChartKpi(page: Page, buttonIndex: number, label: string): Promise<ChartKpi | undefined> {
  try {
    const kpiText = await page.evaluate((idx: number) => {
      const buttons = Array.from(document.querySelectorAll('[role=button]'))
        .filter(el => el.textContent?.includes('Download CSV'));
      const btn = buttons[idx];
      if (!btn) return null;

      // Walk up to find the chart section container.
      let section: HTMLElement | null = btn as HTMLElement;
      for (let i = 0; i < 10; i++) {
        section = section.parentElement;
        if (!section) break;
        const rect = section.getBoundingClientRect();
        if (rect.height > 200) break;
      }
      if (!section) return null;

      const sectionRect = section.getBoundingClientRect();

      // Strategy: find all elements in the top portion of the section,
      // check their innerText for KPI patterns, pick the one with the largest font.
      //
      // Meta KPI formats (from the page):
      //   "$1,234.56 USD"          — number between $ and USD
      //   "2,000 Entitlements"     — number before a keyword
      //   "41.63 Minutes"          — number before Minutes
      //   "$0.23 Average revenue per user (USD)" — $ + small number + description
      //
      // The KPI number is always the largest-font element in the section header.

      const candidates: { text: string; numeric: string; top: number; fontSize: number }[] = [];

      // Walk all elements (not just text nodes) to capture composite text
      const allElements = section.querySelectorAll('*');
      for (let i = 0; i < allElements.length; i++) {
        const el = allElements[i] as HTMLElement;
        const style = window.getComputedStyle(el);
        const fontSize = parseFloat(style.fontSize) || 0;

        // Only look at elements with substantial font size (likely KPI, not labels)
        if (fontSize < 16) continue;

        const rect = el.getBoundingClientRect();
        // Only top 40% of section
        const relativeTop = (rect.top - sectionRect.top) / sectionRect.height;
        if (relativeTop > 0.4) continue;

        // Prefer direct child text nodes to avoid picking up nested percentage text,
        // but fall back to full textContent when direct text is empty (KPI wrapped in spans).
        let kpiText = Array.from(el.childNodes)
          .filter(n => n.nodeType === Node.TEXT_NODE)
          .map(n => (n.textContent ?? '').trim())
          .join('')
          .trim();

        if (!kpiText) {
          // Fallback: use full text, but only first line to avoid picking up sub-elements
          const full = (el.textContent ?? '').trim();
          const firstLine = full.split('\n')[0].trim();
          kpiText = firstLine;
        }

        if (!kpiText) continue;
        // Skip percentage values
        if (kpiText.includes('%')) continue;

        // Try to extract a numeric KPI from the text:
        // Pattern 1: "$1,234.56" or "$0.23" (monetary, possibly with $ as part of text)
        // Pattern 2: "1,234" or "5678" (plain count)
        // Pattern 3: "41.63" (decimal number, often followed by "Minutes" in a sibling)
        let numericMatch: string | null = null;

        // Check for monetary: "$1,234.56" or "$0.23" possibly followed by "USD" or description
        const moneyMatch = kpiText.match(/\$([\d,]+(?:\.\d+)?)/);
        if (moneyMatch) {
          numericMatch = '$' + moneyMatch[1];
        }

        // Check for "XX.XX Minutes" pattern
        if (!numericMatch) {
          const minMatch = kpiText.match(/^([\d,.]+)\s*min(?:utes?)?/i);
          if (minMatch) numericMatch = minMatch[0].trim();
        }

        // Check for number at start followed by a keyword:
        // "2,000 Entitlements" | "1,750 New users" | "4,000 Users"
        if (!numericMatch) {
          const leadingNum = kpiText.match(/^([\d,]+(?:\.\d+)?)\s+[A-Za-z]/);
          if (leadingNum) numericMatch = leadingNum[1];
        }

        // Check for pure numeric text (no surrounding text)
        if (!numericMatch) {
          const numMatch = kpiText.match(/^([\d,]+(?:\.\d+)?)$/);
          if (numMatch) numericMatch = numMatch[1];
        }

        if (!numericMatch) continue;

        candidates.push({ text: kpiText, numeric: numericMatch, top: rect.top, fontSize });
      }

      if (candidates.length === 0) return null;

      // Primary: largest font; Secondary: closest to top
      candidates.sort((a, b) => b.fontSize - a.fontSize || a.top - b.top);
      return candidates[0].text;
    }, buttonIndex);

    if (!kpiText) {
      logger.debug(`[kpi] No KPI found for "${label}" (button #${buttonIndex})`);
      return undefined;
    }

    const numeric = parseKpiNumeric(kpiText);
    logger.info(`[kpi] "${label}": ${kpiText}${numeric !== undefined ? ` (${numeric})` : ''}`);
    return { label, value: kpiText, numeric };
  } catch (err) {
    logger.warn(`[kpi] Scrape failed for "${label}" (button #${buttonIndex}): ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
}

/** Parse a KPI display string into a numeric value */
function parseKpiNumeric(text: string): number | undefined {
  // "41.63 Minutes" → 41.63
  const minMatch = text.match(/^([\d,.]+)\s*min(?:utes?)?/i);
  if (minMatch) {
    const v = Number(minMatch[1].replace(/,/g, ''));
    return Number.isFinite(v) ? v : undefined;
  }
  // "$5,678 USD" or "$0.49 Average..." → extract number after $
  const moneyMatch = text.match(/\$([\d,]+(?:\.\d+)?)/);
  if (moneyMatch) {
    const v = Number(moneyMatch[1].replace(/,/g, ''));
    return Number.isFinite(v) ? v : undefined;
  }
  // "6,509 Entitlements" or "199 First-time entitlements" → leading number
  const leadingMatch = text.match(/^([\d,]+(?:\.\d+)?)/);
  if (leadingMatch) {
    const v = Number(leadingMatch[1].replace(/,/g, ''));
    return Number.isFinite(v) ? v : undefined;
  }
  return undefined;
}

async function downloadAllVisible(page: Page, prefix: string, downloads: CsvDownload[], snapshotDate?: string): Promise<void> {
  const count = await page.locator('[role=button]:has-text("Download CSV")').count();
  for (let index = 0; index < count; index += 1) {
    await downloadButton(page, index, `${prefix}_${index + 1}`, downloads, snapshotDate);
  }
}

async function downloadButton(page: Page, index: number, label: string, downloads: CsvDownload[], snapshotDate?: string): Promise<void> {
  try {
    const button = page.locator('[role=button]:has-text("Download CSV")').nth(index);
    const count = await button.count();
    if (count === 0) {
      logger.warn(`[csv] Download button #${index} not found for "${label}", skipping`);
      return;
    }
    await button.scrollIntoViewIfNeeded().catch(() => undefined);
    await page.waitForTimeout(400);

    const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
    await button.click({ timeout: 10000 });
    const download = await downloadPromise;
    const filename = download.suggestedFilename();
    const filepath = path.join(getCsvCaptureDir(snapshotDate), `${label}__${sanitizeFilename(filename)}`);

    await download.saveAs(filepath);
    const content = fs.readFileSync(filepath, 'utf8');
    downloads.push({
      label,
      filename,
      filepath,
      content,
      header: content.split(/\r?\n/).find(Boolean),
    });
  } catch (err) {
    logger.warn(`[csv] Download failed for "${label}" (button #${index}): ${err instanceof Error ? err.message : err}`);
  }
}

function getCsvCaptureDir(snapshotDate?: string): string {
  const dir = snapshotDate
    ? path.join(env.SCRAPER_CAPTURE_DIR, 'csv', snapshotDate)
    : path.join(env.SCRAPER_CAPTURE_DIR, 'csv');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sanitizeFilename(filename: string): string {
  return filename.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

export function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function parseLocalDate(value: string): Date | null {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return formatDate(date) === value ? date : null;
}

function diffDays(start: Date, end: Date): number {
  const dayMs = 24 * 60 * 60 * 1000;
  return Math.round((end.getTime() - start.getTime()) / dayMs);
}
