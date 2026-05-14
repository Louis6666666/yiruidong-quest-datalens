import fs from 'fs';
import path from 'path';
import type { Locator, Page } from 'playwright';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { detectRateLimit, RateLimitError } from './rateLimit';
import { assertNotCoolingDown, recordMetaAction } from './pacing';
import { assertPageHealthy } from './pageState';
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

export type PanelPath = 'overview' | 'funnel' | 'revenue' | 'add-on-content' | 'user-engagement';

// All pauses are jittered ranges classified by whether they sit between two
// simulated user inputs (.click / keyboard / mouse.wheel) or between non-input
// ops (JS scrolls, animation settles, signal-arrival waits).
//
// Principle (audit 2026-05-09): between two simulated inputs the gap must be
// ≥1s; non-input gaps are free to be sub-1s. Fixed-duration waits were the
// dominant robotic signature in the pre-refactor code.

/** Gap between two simulated user inputs. */
const INPUT_GAP_MS_RANGE: [number, number] = [1_000, 1_700];
/** Internal settle for non-input ops (JS scroll, animation, state read). */
const SETTLE_MS_RANGE: [number, number] = [150, 400];
/** Single tick within a continuous JS scroll-survey gesture. */
const SCROLL_TICK_MS_RANGE: [number, number] = [450, 750];
/** Cap on waiting for a graphql/networkidle signal that may never fire. */
const SIGNAL_WAIT_CAP_MS = 5_000;
const SCROLL_STEP_PX = 420;

function jitter(range: [number, number]): number {
  const [min, max] = range;
  return min + Math.floor(Math.random() * Math.max(0, max - min));
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Pause to enforce ≥1s gap before the next simulated input. Call after a
 * .click() / mouse.wheel / keyboard.* op, or before a critical click that
 * follows non-input ops. Always jittered — fixed gaps are a bot signature.
 */
export async function waitAfterInput(
  page: Page,
  label: string,
  range: [number, number] = INPUT_GAP_MS_RANGE,
): Promise<void> {
  const ms = jitter(range);
  logger.debug(`[human] input-gap ${ms}ms (${label})`);
  await page.waitForTimeout(ms);
}

/** Pause for non-input ops (JS scroll, animation, state-read). Sub-1s OK. */
async function settle(label: string, range: [number, number] = SETTLE_MS_RANGE): Promise<void> {
  const ms = jitter(range);
  logger.debug(`[human] settle ${ms}ms (${label})`);
  await sleep(ms);
}

/**
 * Scroll smoothly from top to bottom and back, in human-paced steps with
 * brief pauses, so any deferred / lazy-loaded sections (long addon items
 * tables, retention cohorts, etc.) get rendered before we try to scrape
 * them. Particularly important for monthly date ranges where item lists
 * are longer and Meta's UI virtualizes more aggressively.
 *
 * The default is intentionally cheap (a few seconds per call) — the goal
 * is to nudge the page into rendering, not to simulate a sustained scroll
 * survey.
 */
async function humanScrollSurvey(page: Page, label: string): Promise<void> {
  const viewport = page.viewportSize() ?? { width: 1440, height: 900 };
  const startStep = Math.floor(viewport.height * 0.6);

  // Event-driven render readiness: networkidle fires before Meta's analytics
  // chart sections finish their second-wave async render (chart-data XHRs
  // arrive AFTER the initial networkidle window, repaint the chart, then
  // populate Download CSV buttons). Wait for at least one Download CSV
  // button to appear — that's the strongest "chart actually rendered" signal
  // we have. Also accept "page grew tall enough to scroll" as a backup
  // (some panels like overview have no Download CSV buttons but do grow
  // in height as their content populates). Cap at 12s — observed regression
  // 2026-05-09: with a 5s cap (or no wait at all) the funnel page on goto
  // was still ~viewport-height when scroll-survey ran, lazy-loaded sections
  // never triggered → all download clicks 30s-timed-out. The original
  // pre-refactor code happened to wait a fixed 10s here which masked the
  // race; this is the principled fix.
  await page.waitForFunction(
    minHeight => {
      const grew = document.body.scrollHeight > minHeight;
      const hasDownloadButton = document.querySelector('[role="button"]') !== null
        && Array.from(document.querySelectorAll('[role="button"]'))
             .some(el => (el.textContent ?? '').includes('Download CSV'));
      return grew || hasDownloadButton;
    },
    viewport.height + 200,
    { timeout: 12_000 },
  ).catch(() => undefined);

  try {
    let totalScrolled = 0;
    for (let i = 0; i < 12; i += 1) {
      const beforeHeight = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
      await page.evaluate(step => window.scrollBy(0, step), startStep).catch(() => undefined);
      totalScrolled += startStep;
      await settle('scroll-survey tick', SCROLL_TICK_MS_RANGE);
      const afterScrollY = await page.evaluate(() => window.scrollY).catch(() => 0);
      const docHeight = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
      // Stop when we've reached the bottom (scroll position no longer growing
      // OR the doc didn't grow but we're past its end).
      if (afterScrollY + viewport.height >= docHeight - 4) break;
      // Defensive: if the page expanded a lot mid-scroll, allow a few more iters.
      if (docHeight > beforeHeight) continue;
    }
    logger.debug(`[human] scroll-survey scrolled=${totalScrolled}px (${label})`);
    await settle('scroll-survey before-top');
    // Jump back to top quickly — date picker etc lives there.
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
    await settle('scroll-survey after-top');
  } catch (err) {
    logger.debug(`[human] scroll-survey skipped (${label}): ${err instanceof Error ? err.message : err}`);
  }
}

async function humanScrollIntoView(page: Page, locator: Locator, label: string): Promise<void> {
  const viewport = page.viewportSize() ?? { width: 1440, height: 900 };
  const margin = Math.min(120, Math.floor(viewport.height * 0.15));

  for (let i = 0; i < 30; i += 1) {
    const box = await locator.boundingBox().catch(() => null);
    if (!box) return;

    const visibleTop = box.y >= margin;
    const visibleBottom = box.y + Math.min(box.height, 40) <= viewport.height - margin;
    if (visibleTop && visibleBottom) {
      // Already in view — caller will likely click next, so enforce input-gap.
      await waitAfterInput(page, `scroll-into-view ${label} (already visible)`);
      return;
    }

    const targetY = viewport.height * 0.45;
    const rawDelta = box.y - targetY;
    const delta = Math.max(-SCROLL_STEP_PX, Math.min(SCROLL_STEP_PX, rawDelta));
    if (Math.abs(delta) < 20) break;

    logger.debug(`[human] scroll ${Math.round(delta)}px toward ${label}`);
    // JS scrollBy is not a synthesized input event — pace with settle, not input-gap.
    // (Pre-refactor used page.mouse.wheel + 250ms gap, which read as 30 wheel inputs
    // at sub-1s intervals — clear bot signature.)
    await page.evaluate(d => window.scrollBy(0, d), delta).catch(() => undefined);
    await settle(`scroll step toward ${label}`);
  }

  await locator.scrollIntoViewIfNeeded().catch(() => undefined);
  // Final wait before caller's click — input-gap.
  await waitAfterInput(page, `scroll-into-view ${label} (final)`);
}

export async function openAnalyticsPanel(
  page: Page,
  product: Product,
  panel: PanelPath,
  dateRange?: AnalyticsDateRangeInput,
): Promise<void> {
  const range = getAnalyticsDateRange(dateRange);

  // Product-first backfills call the same scraper repeatedly for consecutive
  // weeks. When we are already on this product/panel, prefer Meta's own date
  // range picker instead of a full page.goto. If the UI interaction is brittle
  // on a real page, fall back to the old URL-navigation path below.
  if (isCurrentAnalyticsPanel(page.url(), product.id, panel)) {
    if (isCurrentAnalyticsDateRange(page.url(), range)) {
      logger.info(`[analytics] ${product.id}/${panel} already on ${range.startDate}..${range.endDate}; reusing page`);
      return;
    }

    const started = Date.now();
    logger.info(`[analytics] switching date in-page for ${product.id}/${panel}: ${range.startDate}..${range.endDate}`);
    const switched = await setAnalyticsDateRange(page, range.startDate, range.endDate).catch((err) => {
      logger.warn(`[analytics] in-page date switch failed for ${product.id}/${panel}: ${err instanceof Error ? err.message : err}`);
      return false;
    });

    if (switched) {
      logger.info(`[analytics] in-page date switch complete for ${product.id}/${panel}: ${range.startDate}..${range.endDate} in ${Date.now() - started}ms`);
      const limit = await detectRateLimit(page);
      if (limit) throw limit;
      return;
    }

    logger.warn(`[analytics] falling back to URL navigation for ${product.id}/${panel}: ${range.startDate}..${range.endDate}`);
  }

  const url = getAnalyticsPanelUrl(product.id, panel, dateRange);
  const started = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
  recordMetaAction('goto');
  assertNotCoolingDown();
  let networkidleFailed = false;
  await page.waitForLoadState('networkidle').catch((err) => {
    networkidleFailed = true;
    logger.warn(`[analytics] networkidle did not fire after goto ${product.id}/${panel} ${range.startDate}..${range.endDate}: ${err instanceof Error ? err.message : err}`);
  });
  assertNotCoolingDown();
  // No fixed input-gap here: page.goto/networkidle are non-input ops, and the
  // humanScrollSurvey below provides plenty of natural spacing before the next
  // .click() the panel scraper will issue.
  logger.info(`[analytics] page URL load complete for ${product.id}/${panel}: ${range.startDate}..${range.endDate} in ${Date.now() - started}ms`);

  // Throw early if Meta has rate-limited us so the caller can back off cleanly.
  // networkidle failing is itself a strong rate-limit signal — Meta either
  // never finished serving the page or kept retrying blocked requests. In
  // that case scan the DOM aggressively (and treat empty body as suspicious).
  const limit = await detectRateLimit(page);
  if (limit) throw limit;
  if (networkidleFailed) {
    // Sometimes the page text is brief enough that no rate-limit phrase
    // matches. If networkidle never fired AND the page is shorter than a
    // viewport, that's almost certainly Meta either throttling us or
    // serving a blank error page. Engage cooldown so we don't burn through
    // the rest of the run on dead requests.
    const docHeight = await page.evaluate(() => document.body?.scrollHeight ?? 0).catch(() => 0);
    const vp = page.viewportSize() ?? { width: 1440, height: 900 };
    if (docHeight > 0 && docHeight < vp.height + 100) {
      logger.warn(`[analytics] networkidle failed AND page is short (${docHeight}px ≤ viewport+100); treating as rate limit`);
      throw new RateLimitError(
        `Suspected rate limit: networkidle did not fire and page is empty (${docHeight}px)`,
      );
    }
  }

  // Centralized page-state check — catches "Unable to Load Content", auth
  // redirects, generic Meta error pages, etc. Throws PageUnavailableError or
  // RateLimitError so caller can fast-skip without waiting 60s for elements
  // that will never appear.
  await assertPageHealthy(page, `openAnalyticsPanel ${product.id}/${panel} ${range.startDate}..${range.endDate}`);

  // Scroll-survey on first arrival so lazy-loaded sections render before
  // the panel-scraper goes hunting for download buttons.
  await humanScrollSurvey(page, `${product.id}/${panel} initial`);
}

export async function setAnalyticsDateRange(
  page: Page,
  startDate: string,
  endDate: string,
): Promise<boolean> {
  const start = parseLocalDate(startDate);
  const end = parseLocalDate(endDate);
  if (!start || !end || end < start) {
    throw new Error(`Invalid analytics date range: ${startDate} to ${endDate}`);
  }

  // Date range control lives near the top of Meta Analytics pages. Previous
  // panel downloads may leave the page scrolled near the bottom; scroll back
  // before locating so off-viewport controls are still considered/clickable.
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
  await settle('pre-date-picker scroll-to-top');

  const dateRangeButton = await findAnalyticsDateRangeButton(page, start, end);

  if (await dateRangeButton.count() === 0) {
    logger.warn('[analytics] date range button not found');
    return false;
  }

  await humanScrollIntoView(page, dateRangeButton, 'analytics date range button');
  assertNotCoolingDown();
  await dateRangeButton.click({ timeout: 10_000 });
  recordMetaAction('click');
  await waitAfterInput(page, 'open analytics date picker');

  const customRadio = page.getByRole('radio', { name: /custom/i }).first();
  if (await customRadio.count()) {
    await customRadio.click().catch(() => undefined);
    recordMetaAction('click');
    await waitAfterInput(page, 'select CUSTOM date preset');
  } else {
    const customText = page.getByText(/CUSTOM|自定义/i).first();
    if (await customText.count()) {
      await customText.click().catch(() => undefined);
      recordMetaAction('click');
      await waitAfterInput(page, 'select CUSTOM date preset');
    }
  }

  const startClicked = await clickCalendarDay(page, start, 'start');
  if (!startClicked) return false;
  await waitAfterInput(page, `select start date ${startDate}`);

  const endClicked = await clickCalendarDay(page, end, 'end');
  if (!endClicked) return false;
  await waitAfterInput(page, `select end date ${endDate}`);

  const updateButton = page.getByRole('button', { name: /更新|Update|Apply/i }).last();
  if (await updateButton.count() === 0) {
    logger.warn('[analytics] date picker update/apply button not found');
    return false;
  }

  const waitForResponse = page.waitForResponse(
    response => response.url().includes('graphql') || response.url().includes('analytics'),
    { timeout: env.SCRAPER_TIMEOUT_MS },
  ).catch((err) => {
    logger.warn(`[analytics] graphql/analytics response did not arrive after date apply ${startDate}..${endDate}: ${err instanceof Error ? err.message : err}`);
    return undefined;
  });
  await updateButton.click({ timeout: 10_000 });
  recordMetaAction('click');
  await waitForResponse;
  assertNotCoolingDown();
  await page.waitForLoadState('networkidle').catch((err) => {
    logger.warn(`[analytics] networkidle did not fire after date apply ${startDate}..${endDate}: ${err instanceof Error ? err.message : err}`);
  });
  assertNotCoolingDown();
  // Re-check page state after the date change — Meta sometimes flips into a
  // "no data for this range" overlay only after the new date applies.
  await assertPageHealthy(page, `setAnalyticsDateRange ${startDate}..${endDate}`);
  // No fixed input-gap here: graphql + networkidle are non-input ops, and
  // humanScrollSurvey below provides natural spacing before the next click.

  // After the new date range is committed, do a human-paced scroll to the
  // bottom and back. Meta's analytics page lazy-loads several below-the-fold
  // sections (long addon items lists, retention cohorts) — without this,
  // the CSV download buttons for those sections may be unrendered when we
  // try to click them, and we silently miss data. Especially impactful for
  // monthly ranges where lists are longer.
  await humanScrollSurvey(page, `${startDate}..${endDate}`);

  return true;
}

export function getAnalyticsPanelUrl(
  productId: string,
  panel?: PanelPath,
  dateRange?: AnalyticsDateRangeInput,
): string {
  const base = `https://developers.meta.com/horizon/manage/applications/${encodeURIComponent(productId)}/analytics`;
  const path = !panel || panel === 'overview' ? `${base}/` : `${base}/${panel}/`;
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
  const isMonthly = range.periodDays >= 28;

  // Monthly mode: per operator instruction, skip last-touch entirely. Only
  // event-surface monthly is in scope until Meta backfills monthly last-touch.
  if (isMonthly && attribution === 'last-touch surface') {
    logger.info(`[funnel] monthly last-touch deferred per operator policy; skipping ${product.id} ${range.startDate}..${range.endDate}`);
    return { downloads, kpis };
  }

  await openAnalyticsPanel(page, product, 'funnel', options.dateRange);
  logger.info(`[funnel] entering setFunnelAttribution for ${product.id} ${range.startDate}..${range.endDate} attribution=${attribution}`);
  const chartRefreshed = await setFunnelAttribution(page, attribution);
  logger.info(`[funnel] setFunnelAttribution returned chartRefreshed=${chartRefreshed} for ${product.id} ${range.startDate}..${range.endDate} attribution=${attribution}`);

  // Quick-fail: if graphql didn't fire after attribution switch, the chart
  // hasn't repopulated. Download CSV buttons may still exist on the page but
  // clicking them either downloads stale CSVs from the previous attribution
  // (worse than nothing — would persist wrong data) or stays unresponsive
  // and 30s-waits per button. Either way, no useful download is happening
  // for this (date, attribution) tuple — return empty so the caller marks
  // this scrape as failed and moves on. Saves ~60s/month on doomed scrapes
  // (HS/PD funnel pre-cutoff, 2025-11 transitional).
  //
  // Monthly bypass: the rationale above is CSV-specific. On monthly we read
  // KPI numbers from the DOM (which renders even when graphql is cached/
  // already settled from a previous visit), so a missing graphql signal
  // isn't grounds to skip — try the DOM scrape regardless.
  if (!chartRefreshed && !isMonthly) {
    logger.warn(`[funnel] skipping download phase for ${product.id} ${range.startDate}..${range.endDate} attribution=${attribution} — chart did not refresh (no graphql response)`);
    return { downloads, kpis };
  }
  if (!chartRefreshed && isMonthly) {
    logger.info(`[funnel] proceeding with monthly DOM scrape despite chartRefreshed=false (combobox may have been a no-op)`);
  }
  logger.info(`[funnel] starting ${isMonthly ? 'KPI scrape' : 'CSV download'} phase for ${product.id} ${range.startDate}..${range.endDate} attribution=${attribution}`);

  // Monthly: skip CSV downloads; capture per-tab KPI numbers from the chart
  // section. Each time-series tab (Reach / Clicks / Conversions / Wishlist
  // adds) displays a single headline total above its chart that represents
  // the natural-month sum the operator wants. Surface breakdown JSON
  // (surface_totals / surface_rates) stays NULL on monthly — frontend can
  // derive surface mix from weekly snapshots if needed.
  const maybeDownload = isMonthly
    ? async (_i: number, _label: string) => undefined
    : (i: number, label: string) => downloadButton(page, i, label, downloads, sd);

  // Funnel conversion CSVs (app_funnel_steps / reach_to_conversion) are redundant —
  // surface_totals "All" row contains the same data plus wishlist column.
  //
  // Bug fixed 2026-04-30: Meta's UI remembers the last selected tab across
  // navigations, so a fresh page load could land on the "Conversion rates"
  // tab from a previous session. The first download then captured rates
  // content under the totals label, leaving panel_funnel reach/clicks/
  // conversions NULL for ~12 affected weeks. Click the totals tab explicitly
  // before download. Try multiple known tab names — Meta has used "Totals"
  // and "Events" historically; clickTab returns false silently if the tab
  // doesn't exist, so trying a list is safe.
  for (const name of ['Totals', 'Events', 'Surface totals']) {
    if (await clickTab(page, name)) break;
  }
  await maybeDownload(1, 'funnel_events_by_surface_totals');
  await clickTab(page, 'Conversion rates');
  await maybeDownload(1, 'funnel_events_by_surface_conversion_rates');

  // Monthly: funnel KPIs live as 4 big-font numbers at the top of the page
  // (the funnel diagram totals), not anchored to Download CSV buttons. Pull
  // them in document order — Meta renders them left-to-right as
  // Reach → Clicks → Conversions → Adds (matches the chart-tab order used
  // in the weekly CSV path above).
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
        // Strict: a comma-grouped integer (1,234 / 12,345 / 867,116). The
        // funnel diagram uses this format; we deliberately ignore non-comma
        // numbers (axis labels, percentages, etc).
        if (!/^[\d]{1,3}(,[\d]{3})+$/.test(direct)) continue;
        const numeric = parseInt(direct.replace(/,/g, ''), 10);
        if (!Number.isFinite(numeric)) continue;
        big.push({ value: direct, numeric, top: el.getBoundingClientRect().top });
      }
      // Sort top-to-bottom, then by document order at the same line.
      big.sort((a, b) => a.top - b.top);
      // Dedup adjacent identicals (some pages render shadow DOM mirrors).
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

  // For weekly path only: still iterate the per-tab CSVs.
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

export async function downloadRevenueCsvs(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const downloads: CsvDownload[] = [];
  const kpis: ChartKpi[] = [];
  const range = getAnalyticsDateRange(dateRange);
  const sd = range.snapshotDate;
  // Monthly mode (period_days >= 28): Meta's monthly view returns aggregated
  // CSVs (by item, not by date) that don't fit the weekly per-day schema. We
  // collect KPI cards from the DOM only — daily-granularity series are
  // assembled from weekly snapshots in the frontend. See memory
  // feedback_monthly_no_csv.md.
  const isMonthly = range.periodDays >= 28;
  const maybeDownload = isMonthly
    ? async (_i: number, _label: string) => undefined
    : (i: number, label: string) => downloadButton(page, i, label, downloads, sd);
  await openAnalyticsPanel(page, product, 'revenue', dateRange);

  const isPaid = product.product_type === 'paid';

  // Count download buttons to detect page layout
  const buttonCount = await page.locator('[role=button]:has-text("Download CSV")').count();
  logger.info(`[revenue] ${product.name}: ${buttonCount} download buttons found (isPaid=${isPaid}, isMonthly=${isMonthly})`);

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
    await maybeDownload(0, 'revenue_total_revenue');

    // 2. App sales revenue — Tab ① Revenue (USD) — KPI + CSV
    const kpiAppSales = await scrapeChartKpi(page, 1, 'revenue_app_sales_revenue');
    if (kpiAppSales) kpis.push(kpiAppSales);
    await maybeDownload(1, 'revenue_app_sales_revenue');

    // 2. App sales revenue — Tab ② Copies sold — KPI + CSV
    await clickTab(page, 'Copies sold');
    const kpiCopies = await scrapeChartKpi(page, 1, 'revenue_copies_sold');
    if (kpiCopies) kpis.push(kpiCopies);
    await maybeDownload(1, 'revenue_copies_sold');

    // Switch back to Revenue (USD) tab for next sections
    await clickTab(page, 'Revenue (USD)');

    // 3. App entitlements — KPI + CSV
    const kpiAppEnt = await scrapeChartKpi(page, 2, 'revenue_app_entitlements');
    if (kpiAppEnt) kpis.push(kpiAppEnt);
    await maybeDownload(2, 'revenue_app_entitlements');

    // 4. Add-on content revenue — Tab ① Revenue (USD) — KPI + CSV
    const kpiAddonUsd = await scrapeChartKpi(page, 3, 'revenue_addon_revenue_usd');
    if (kpiAddonUsd) kpis.push(kpiAddonUsd);
    await maybeDownload(3, 'revenue_addon_revenue_usd');

    // 4. Add-on content revenue — Tab ② Entitlements — KPI + CSV
    await clickTab(page, 'Entitlements');
    const kpiAddonEnt = await scrapeChartKpi(page, 3, 'revenue_addon_entitlements');
    if (kpiAddonEnt) kpis.push(kpiAddonEnt);
    await maybeDownload(3, 'revenue_addon_entitlements');

    // 5. Add-on content items (table)
    await maybeDownload(4, 'revenue_addon_items');

    // 6. Refunds — KPI + CSV
    const kpiRefunds = await scrapeChartKpi(page, 5, 'revenue_refunds');
    if (kpiRefunds) kpis.push(kpiRefunds);
    await maybeDownload(5, 'revenue_refunds');

    // 7. Refunds by reason (table)
    await maybeDownload(6, 'revenue_refunds_by_reason');
  } else {
    // Free (IAP) product layout — original 5 sections:
    //   0: Total revenue
    //   1: App entitlements
    //   2: Add-on content revenue (Tab: Revenue USD / Entitlements)
    //   3: Add-on content items

    // 1. Total revenue — KPI + CSV
    const kpiTotalRevenue = await scrapeChartKpi(page, 0, 'revenue_total_revenue');
    if (kpiTotalRevenue) kpis.push(kpiTotalRevenue);
    await maybeDownload(0, 'revenue_total_revenue');

    // 2. App entitlements — KPI + CSV
    const kpiAppEnt = await scrapeChartKpi(page, 1, 'revenue_app_entitlements');
    if (kpiAppEnt) kpis.push(kpiAppEnt);
    await maybeDownload(1, 'revenue_app_entitlements');

    // 3. Add-on content revenue — Tab ① Revenue (USD) — KPI + CSV
    const kpiAddonUsd = await scrapeChartKpi(page, 2, 'revenue_addon_revenue_usd');
    if (kpiAddonUsd) kpis.push(kpiAddonUsd);
    await maybeDownload(2, 'revenue_addon_revenue_usd');

    // 3. Add-on content revenue — Tab ② Entitlements — KPI + CSV
    await clickTab(page, 'Entitlements');
    const kpiAddonEnt = await scrapeChartKpi(page, 2, 'revenue_addon_entitlements');
    if (kpiAddonEnt) kpis.push(kpiAddonEnt);
    await maybeDownload(2, 'revenue_addon_entitlements');

    // 4. Add-on content revenue by item (table, no KPI)
    await maybeDownload(3, 'revenue_addon_items');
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
  // Monthly mode: skip CSVs (see feedback_monthly_no_csv.md). Keep KPI scrapes
  // and tab clicks since each tab carries a distinct monthly KPI value.
  const isMonthly = range.periodDays >= 28;
  const maybeDownload = isMonthly
    ? async (_i: number, _label: string) => undefined
    : (i: number, label: string) => downloadButton(page, i, label, downloads, sd);
  await openAnalyticsPanel(page, product, 'add-on-content', dateRange);

  // Time series tabs — each has a KPI in the top-left that changes with tab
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

export async function downloadEngagementCsvs(
  page: Page,
  product: Product,
  dateRange?: AnalyticsDateRangeInput,
): Promise<PanelDownloadResult> {
  const downloads: CsvDownload[] = [];
  const kpis: ChartKpi[] = [];
  const range = getAnalyticsDateRange(dateRange);
  const sd = range.snapshotDate;
  // Monthly mode: skip CSVs (see feedback_monthly_no_csv.md). Keep KPI scrapes
  // and combobox switches since each combo populates a distinct KPI value.
  // Retention block is download-only (no KPI), so skip it entirely on monthly.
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
  // Each combo wrapped in try-catch so one failure doesn't lose all KPIs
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

  // Retention block: download-only (no KPI on these). On monthly we skip
  // entirely so the 4 combobox cycles + waits (~30s) don't happen.
  if (!isMonthly) {
    // Scroll retention section into view before interacting with its comboboxes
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

/**
 * @returns true if a graphql response arrived (chart data refreshed for the
 *          new attribution); false if the 5s race timed out without one.
 *          Caller can use this signal to skip the download phase early —
 *          if no graphql arrived, the chart hasn't been repopulated for this
 *          (date, attribution) tuple and download buttons will return empty
 *          files (or trigger 30s waitForEvent timeouts). Saves ~60s/month
 *          on data-less months (e.g., HS/PD funnel pre-cutoff months,
 *          transitional 2025-11 funnel for any product).
 */
export async function setFunnelAttribution(
  page: Page,
  attribution: FunnelAttribution,
): Promise<boolean> {
  const label = attribution === 'event surface' ? 'Event surface' : 'Last-touch surface';

  // Short-circuit 2026-05-12: if the combobox is already showing the target
  // attribution, do nothing and return true. The "true" claim here is that
  // the chart was last refreshed by whatever step ran before this call
  // (page.goto, or in-page date switch via setAnalyticsDateRange — both
  // fire chart-data graphql themselves). Without this short-circuit, the
  // existing flow below would click an already-selected combobox option
  // (a no-op), the graphql listener would never resolve, the SIGNAL_WAIT_CAP_MS
  // timeout would pop, chartRefreshed would come back false, and
  // downloadFunnelCsvs would refuse to download. This was the root cause
  // of the "0 CSVs, none with content" persist-refused failures observed on
  // the attribution-outer / date-inner full-backfill order (smoke run
  // 19:34, ~10 funnel weeks failed in a row).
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
    // Don't fail the whole scrape on a pre-check probe. Fall through to the
    // existing click path; if attribution is already set there, that path
    // will return false and downloadFunnelCsvs will skip — same behavior as
    // before this short-circuit was added.
    logger.warn(`[analytics] funnel attribution pre-check threw, falling through: ${err instanceof Error ? err.message : err}`);
  }

  // Bug fixed 2026-04-30: this used to only call setComboboxByText, which
  // returns after a 1.5s wait — not enough for the chart's per-attribution
  // graphql query to land. Hitting Download then captured the previous
  // attribution's stale chart state, so for ~13 PD/DF weeks the last-touch
  // CSVs cycled through 4 cached snapshots regardless of the active week.
  // Mirror the date-range switch's settle pattern: arm a graphql listener
  // BEFORE the combobox change, await it (capped) after the click, then
  // wait for networkidle + a generous post-toggle pause.
  let graphqlArrived = false;
  const waitForGql = page.waitForResponse(
    response => response.url().includes('graphql'),
    { timeout: env.SCRAPER_TIMEOUT_MS },
  ).then(() => { graphqlArrived = true; }).catch((err) => {
    logger.warn(`[analytics] graphql response did not arrive after attribution → ${label}: ${err instanceof Error ? err.message : err}`);
  });

  await setComboboxByText(page, /Last-touch surface|Event surface|Attribution/i, label);

  // Cap the graphql wait — if the combobox change was a no-op (page already
  // on this attribution), no request fires and we'd otherwise hang for the
  // full SCRAPER_TIMEOUT.
  await Promise.race([
    waitForGql,
    new Promise<void>(resolve => setTimeout(resolve, SIGNAL_WAIT_CAP_MS)),
  ]);
  await page.waitForLoadState('networkidle').catch((err) => {
    logger.warn(`[analytics] networkidle did not fire after attribution → ${label}: ${err instanceof Error ? err.message : err}`);
  });
  // setComboboxByText was input → enforce input-gap before next click (download).
  await waitAfterInput(page, `attribution → ${label}`);
  return graphqlArrived;
}

export async function clickTab(page: Page, name: string): Promise<boolean> {
  const tab = page.getByRole('tab', { name, exact: true }).first();
  if (await tab.count() === 0) return false;
  await humanScrollIntoView(page, tab, `tab ${name}`);
  assertNotCoolingDown();
  await tab.click().catch(() => undefined);
  recordMetaAction('click');
  await waitAfterInput(page, `tab ${name}`);
  assertNotCoolingDown();
  return true;
}

export async function setComboboxByText(page: Page, currentPattern: RegExp, option: string): Promise<void> {
  const combobox = page.locator('[role=combobox]:visible')
    .filter({ hasText: currentPattern })
    .first();

  await humanScrollIntoView(page, combobox, `combobox ${option}`);
  await combobox.click();
  recordMetaAction('click');
  await waitAfterInput(page, `open combobox for ${option}`);

  const target = page.getByRole('option', { name: option, exact: true }).first();
  if (await target.count()) {
    assertNotCoolingDown();
    await target.click();
    recordMetaAction('click');
  } else {
    assertNotCoolingDown();
    await page.getByText(option, { exact: true }).last().click();
    recordMetaAction('click');
  }

  await waitAfterInput(page, `select combobox option ${option}`);
  assertNotCoolingDown();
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
    assertNotCoolingDown();
    const button = page.locator('[role=button]:has-text("Download CSV")').nth(index);
    const count = await button.count();
    if (count === 0) {
      logger.warn(`[csv] Download button #${index} not found for "${label}", skipping`);
      return;
    }
    await humanScrollIntoView(page, button, `download ${label}`);

    const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
    assertNotCoolingDown();
    await button.click({ timeout: 10000 });
    recordMetaAction('download');
    await waitAfterInput(page, `download click ${label}`);
    assertNotCoolingDown();
    const download = await downloadPromise;
    assertNotCoolingDown();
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
    if (err instanceof RateLimitError) throw err;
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

async function findAnalyticsDateRangeButton(page: Page, targetStart: Date, targetEnd: Date): Promise<Locator> {
  const marker = `qdl-date-range-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await page.locator('[data-qdl-analytics-date-range-button]').evaluateAll(elements => {
    for (const element of elements) element.removeAttribute('data-qdl-analytics-date-range-button');
  }).catch(() => undefined);

  const patterns = analyticsDateRangeTextPatterns(page.url(), targetStart, targetEnd);
  for (const pattern of patterns) {
    const candidate = page.locator('button, [role=button]').filter({ hasText: pattern }).first();
    if (await candidate.count()) {
      logger.debug(`[analytics] date range button matched locator pattern: ${pattern}`);
      return candidate;
    }
  }

  const marked = await page.evaluate(({ markerValue, patternSources }) => {
    const regexes = patternSources.map(source => new RegExp(source, 'i'));
    const genericDate = String.raw`(?:20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+20\d{2})`;
    const genericRange = new RegExp(`${genericDate}.{0,40}(?:[–—-]|\\bto\\b|至|到).{0,40}${genericDate}`, 'i');
    const clickableSelector = 'button, [role="button"], [aria-haspopup], a[href], [tabindex]';

    const textOf = (element: Element): string => (element.textContent ?? '').replace(/\s+/g, ' ').trim();
    const isRendered = (element: Element): boolean => {
      const htmlElement = element as HTMLElement;
      const style = window.getComputedStyle(htmlElement);
      if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
      const rect = htmlElement.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const clickableAncestor = (element: Element): HTMLElement | null => {
      let current: Element | null = element;
      for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
        if (current.matches(clickableSelector) && isRendered(current)) return current as HTMLElement;
      }
      return null;
    };
    const matchesDateRange = (text: string): boolean => regexes.some(regex => regex.test(text)) || genericRange.test(text);

    const clickableCandidates = Array.from(document.querySelectorAll(clickableSelector))
      .filter(isRendered)
      .map(element => ({ element: element as HTMLElement, text: textOf(element) }))
      .filter(candidate => candidate.text && matchesDateRange(candidate.text));

    let best: HTMLElement | null = clickableCandidates[0]?.element ?? null;
    if (!best) {
      const textCandidates = Array.from(document.querySelectorAll('body *'))
        .filter(isRendered)
        .filter(element => matchesDateRange(textOf(element)));
      for (const element of textCandidates) {
        best = clickableAncestor(element);
        if (best) break;
      }
    }

    if (!best) return false;
    best.setAttribute('data-qdl-analytics-date-range-button', markerValue);
    return true;
  }, { markerValue: marker, patternSources: patterns.map(pattern => pattern.source) }).catch(() => false);

  if (marked) {
    logger.debug('[analytics] date range button matched DOM evaluate fallback');
  }
  return page.locator(`[data-qdl-analytics-date-range-button="${marker}"]`).first();
}

function analyticsDateRangeTextPatterns(currentUrl: string, targetStart: Date, targetEnd: Date): RegExp[] {
  const ranges: Array<[Date, Date]> = [[targetStart, targetEnd]];
  const currentRange = currentUrlDateRange(currentUrl);
  if (currentRange) ranges.unshift([currentRange.start, currentRange.end]);

  const patterns: RegExp[] = [];
  for (const [start, end] of ranges) {
    const startPattern = dateTextVariants(start).map(escapeRegExp).join('|');
    const endPattern = dateTextVariants(end).map(escapeRegExp).join('|');
    patterns.push(new RegExp(`(?:${startPattern})\\s*(?:[–—-]|to|至|到)\\s*(?:${endPattern})`, 'i'));
  }

  patterns.push(/(?:20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+20\d{2}).{0,40}(?:[–—-]|\bto\b|至|到).{0,40}(?:20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+20\d{2})/i);
  return patterns;
}

function currentUrlDateRange(currentUrl: string): { start: Date; end: Date } | null {
  try {
    const url = new URL(currentUrl);
    const start = parseLocalDate(url.searchParams.get('start') ?? '');
    const endExclusive = parseLocalDate(url.searchParams.get('end') ?? '');
    if (!start || !endExclusive) return null;
    return { start, end: addDays(endExclusive, -1) };
  } catch {
    return null;
  }
}

function dateTextVariants(date: Date): string[] {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const monthShort = new Intl.DateTimeFormat('en-US', { month: 'short' }).format(date);
  const monthLong = new Intl.DateTimeFormat('en-US', { month: 'long' }).format(date);
  return Array.from(new Set([
    formatDate(date),
    `${year}/${month}/${day}`,
    `${year}-${month}-${day}`,
    `${year}年${month}月${day}日`,
    `${year} 年 ${month} 月 ${day} 日`,
    `${monthShort} ${day}, ${year}`,
    `${monthLong} ${day}, ${year}`,
    `${day} ${monthShort} ${year}`,
    `${day} ${monthLong} ${year}`,
  ]));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\ /g, '\\s+');
}

async function clickCalendarDay(page: Page, date: Date, label: string): Promise<boolean> {
  // Backfill targets months that aren't currently visible. Walk the calendar's
  // "Previous month" arrow until the target month is rendered, then click the day.
  // Cap the walk at 36 steps (~3 years) so a malformed widget can't loop forever.
  for (let step = 0; step < 36; step += 1) {
    const names = calendarDayNames(date);
    for (const name of names) {
      const button = page.getByRole('button', { name, exact: true }).first();
      if (await button.count()) {
        assertNotCoolingDown();
        await button.click({ timeout: 10_000 });
        recordMetaAction('click');
        logger.debug(`[analytics] selected ${label} calendar date via aria label: ${name}`);
        return true;
      }
    }

    const moved = await navigateCalendarToMonth(page, date);
    if (!moved) break;
  }

  logger.warn(`[analytics] ${label} calendar date button not found after month walk. Tried: ${calendarDayNames(date).join(' | ')}`);
  return false;
}

/**
 * Click the calendar's "previous/next month" arrow to bring `target` into view.
 * Returns true if a navigation click happened, false if no arrow could be found
 * (signal to caller that further walking is pointless).
 */
async function navigateCalendarToMonth(page: Page, target: Date): Promise<boolean> {
  const visible = await readVisibleCalendarMonth(page);
  if (!visible) return false;

  const targetKey = target.getFullYear() * 12 + target.getMonth();
  const visibleKey = visible.getFullYear() * 12 + visible.getMonth();
  if (targetKey === visibleKey) return false; // already on target

  const direction = targetKey < visibleKey ? 'previous' : 'next';
  const arrow = await findCalendarArrow(page, direction);
  if (!arrow) return false;

  await arrow.click({ timeout: 5_000 }).catch(() => undefined);
  recordMetaAction('click');
  // Caller invokes us in a loop walking N months — each iter is click → click,
  // so enforce the ≥1s input-gap (was a flat 400ms = burst-clicking signature).
  await waitAfterInput(page, `calendar arrow ${direction}`);
  return true;
}

async function readVisibleCalendarMonth(page: Page): Promise<Date | null> {
  return page.evaluate(() => {
    const monthNames = ['january','february','march','april','may','june','july','august','september','october','november','december'];
    const dialog = document.querySelector('[role="dialog"], [role="grid"], [aria-modal="true"]');
    const scope = dialog ?? document.body;
    const text = (scope.textContent ?? '').toLowerCase();
    const m = text.match(/(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{4})/);
    if (!m) return null;
    const monthIdx = monthNames.indexOf(m[1]);
    const year = Number(m[2]);
    if (monthIdx < 0 || !Number.isFinite(year)) return null;
    return new Date(year, monthIdx, 1).toISOString();
  }).then(iso => (iso ? new Date(iso) : null)).catch(() => null);
}

async function findCalendarArrow(page: Page, direction: 'previous' | 'next'): Promise<Locator | null> {
  const namePatterns = direction === 'previous'
    ? [/previous month/i, /prev month/i, /上一月/i, /上个月/i]
    : [/next month/i, /下一月/i, /下个月/i];

  for (const pattern of namePatterns) {
    const candidate = page.getByRole('button', { name: pattern }).first();
    if (await candidate.count()) return candidate;
  }

  const ariaSelector = direction === 'previous'
    ? '[aria-label*="Previous" i], [aria-label*="prev" i], [aria-label*="上一月"]'
    : '[aria-label*="Next" i], [aria-label*="下一月"]';
  const aria = page.locator(ariaSelector).first();
  if (await aria.count()) return aria;

  return null;
}

function calendarDayNames(date: Date): string[] {
  const enGb = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
  const enUs = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
  const zh = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  return Array.from(new Set([enGb, enUs, zh]));
}

function isCurrentAnalyticsPanel(currentUrl: string, productId: string, panel: PanelPath): boolean {
  try {
    const url = new URL(currentUrl);
    const pathname = decodeURIComponent(url.pathname).replace(/\/+$/, '');
    const basePath = `/horizon/manage/applications/${productId}/analytics`;
    if (panel === 'overview') {
      return pathname === basePath;
    }
    return pathname === `${basePath}/${panel}`;
  } catch {
    return false;
  }
}

function isCurrentAnalyticsDateRange(currentUrl: string, range: AnalyticsDateRange): boolean {
  try {
    const url = new URL(currentUrl);
    return url.searchParams.get('start') === range.startDate
      && url.searchParams.get('end') === range.endExclusiveDate;
  } catch {
    return false;
  }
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
