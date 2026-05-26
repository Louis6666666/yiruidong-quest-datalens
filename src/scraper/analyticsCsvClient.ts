import fs from 'fs';
import path from 'path';
import type { Locator, Page } from 'playwright';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { detectRateLimit, RateLimitError } from './rateLimit';
import { assertNotCoolingDown, recordMetaAction } from './pacing';
import { assertPageHealthy, PageUnavailableError } from './pageState';
import type { Product } from '../types/panels';
import { resetByNavigation, withResetOnEmpty } from '@meta/elements/resetByNavigation';
import {
  addDays,
  formatDate,
  parseLocalDate,
  diffDays,
  getAnalyticsPanelUrl,
  getAnalyticsDateRange,
  isCurrentAnalyticsPanel,
  isCurrentAnalyticsDateRange,
} from '@meta/urls';
import type { AnalyticsDateRange, AnalyticsDateRangeInput, PanelPath } from '@meta/urls';

// Re-export URL/date primitives so existing `@scraper/analyticsCsvClient`
// callers (scheduler, panel scrapers, scripts) keep working unchanged.
export { addDays, formatDate, parseLocalDate, getAnalyticsPanelUrl, getAnalyticsDateRange } from '@meta/urls';
export type { AnalyticsDateRange, AnalyticsDateRangeInput, PanelPath } from '@meta/urls';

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

// FunnelAttribution type moved to @collectors/funnel (re-exported at file bottom for backward compat).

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

export async function humanScrollIntoView(page: Page, locator: Locator, label: string): Promise<void> {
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

/**
 * Open a product's analytics panel at the target date range.
 *
 * Contract — restored 2026-05-22 to match the OLD flow that fullBackfill /
 * Hermes / ScrapingWorker have used successfully for ~6 months:
 *
 *   1. If we're NOT on this product+panel: page.goto with date params in the
 *      URL. The URL ?start/?end/?preset=custom drive Meta's data filter on
 *      the initial cold load — CSV downloads will reflect the target window.
 *      The caller then runs its KPI scrape + downloads BEFORE picker is ever
 *      invoked; this is the "first interaction batch" that primes the page.
 *
 *   2. If we ARE on this product+panel AND the URL date params already match
 *      the target: return immediately (idempotent re-entry).
 *
 *   3. If we ARE on this product+panel but the URL date differs from target:
 *      use the in-page picker (setAnalyticsDateRange). Picker only works
 *      AFTER step 1's full download cycle has run at least once — that batch
 *      of interactions is what makes Meta's calendar grid render reliably
 *      on subsequent CUSTOM-clicks. Trying to call picker on a freshly-loaded
 *      panel (no prior downloads) silently fails: dialog opens, CUSTOM-click
 *      registers, but calendar grid never appears.
 *
 * The 2026-05-22 "always call picker" rewrite broke contract step 1 — it
 * removed the goto-only path on iter 1, then iter 1's picker had no prior
 * interactions to lean on. Restoring step 1 lets the full-backfill iteration
 * pattern (iter 1 = URL nav, iter 2..N = picker) work again.
 */
export async function openAnalyticsPanel(
  page: Page,
  product: Product,
  panel: PanelPath,
  dateRange?: AnalyticsDateRangeInput,
): Promise<void> {
  const range = getAnalyticsDateRange(dateRange);

  // Step 2 + 3: already on this product/panel — prefer in-page picker
  // (or short-circuit if URL already matches target).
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

  // Step 1: not on the panel yet (or picker fallback). Single page.goto with
  // date params. Meta's cold load returns default 28-day data regardless of
  // ?start/?end — that is EXPECTED here. The CSVs the caller downloads on
  // iter 1 are the priming interaction batch that makes the picker (and URL
  // params on subsequent gotos) work for iter 2..N. Callers running a true
  // backfill MUST accept iter 1 as a throwaway and re-fetch its target week
  // after the session is warm.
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
  logger.info(`[analytics] page URL load complete for ${product.id}/${panel}: ${range.startDate}..${range.endDate} in ${Date.now() - started}ms`);

  const limit = await detectRateLimit(page);
  if (limit) throw limit;
  if (networkidleFailed) {
    const docHeight = await page.evaluate(() => document.body?.scrollHeight ?? 0).catch(() => 0);
    const vp = page.viewportSize() ?? { width: 1440, height: 900 };
    if (docHeight > 0 && docHeight < vp.height + 100) {
      await assertPageHealthy(page, `openAnalyticsPanel ${product.id}/${panel} ${range.startDate}..${range.endDate} [short-page pre-check]`);
      logger.warn(`[analytics] networkidle failed AND page is short (${docHeight}px ≤ viewport+100); treating as rate limit`);
      throw new RateLimitError(`Suspected rate limit: networkidle did not fire and page is empty (${docHeight}px)`);
    }
  }

  try {
    await assertPageHealthy(page, `openAnalyticsPanel ${product.id}/${panel} ${range.startDate}..${range.endDate}`);
  } catch (err) {
    if (err instanceof PageUnavailableError && err.state.kind === 'no_data') {
      logger.warn(`[analytics] no_data on first open of ${product.id}/${panel}; navigation-reset retry`);
      await resetByNavigation(page, product, panel, dateRange);
      await assertPageHealthy(page, `openAnalyticsPanel ${product.id}/${panel} ${range.startDate}..${range.endDate} [post-reset]`);
      logger.info(`[analytics] reset cleared no_data for ${product.id}/${panel}`);
    } else {
      throw err;
    }
  }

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

  // After CUSTOM-click, the calendar grid lazy-renders. Wait until a month
  // header (e.g. "September 2024", "May 2026") is actually present before
  // letting clickCalendarDay's month-walk logic run — otherwise
  // readVisibleCalendarMonth returns null on the first probe and the walker
  // exits immediately without clicking any arrow (2026-05-22 bug).
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[role="dialog"], [role="grid"], [aria-modal="true"]');
    const scope = dialog ?? document.body;
    const text = (scope.textContent ?? '').toLowerCase();
    return /\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{4}\b/.test(text);
  }, { timeout: 10_000 }).catch(() => {
    logger.warn('[analytics] calendar month header not visible within 10s after CUSTOM click');
  });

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
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch((err) => {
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

// getAnalyticsPanelUrl + getAnalyticsDateRange moved to @meta/urls.
// Imported above and re-exported for backward compat.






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

export async function downloadAllVisible(page: Page, prefix: string, downloads: CsvDownload[], snapshotDate?: string): Promise<void> {
  const count = await page.locator('[role=button]:has-text("Download CSV")').count();
  for (let index = 0; index < count; index += 1) {
    await downloadButton(page, index, `${prefix}_${index + 1}`, downloads, snapshotDate);
  }
}

export async function downloadButton(page: Page, index: number, label: string, downloads: CsvDownload[], snapshotDate?: string): Promise<void> {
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

export function slug(value: string): string {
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

// isCurrentAnalyticsPanel, addDays, formatDate, parseLocalDate, diffDays
// moved to @meta/urls. Imported at top of file; addDays/formatDate/parseLocalDate
// also re-exported for backward compat. isCurrentAnalyticsDateRange removed
// 2026-05-22 — URL date params no longer carry truth (see openAnalyticsPanel).

// ── Collector backward-compat re-exports ────────────────────────────────────
// The 4 panel collector flows (funnel/revenue/addon/engagement) moved to
// src/collectors/ in 2026-05-21 to make the middle-layer split explicit.
// New code should import directly from `@collectors/*`. Existing imports of
// `@scraper/analyticsCsvClient` continue to work via the re-exports below.
export { downloadFunnelCsvs, setFunnelAttribution, type FunnelAttribution } from '@collectors/funnel';
export { downloadRevenueCsvs } from '@collectors/revenue';
export { downloadAddonContentCsvs } from '@collectors/addon';
export { downloadEngagementCsvs } from '@collectors/engagement';
