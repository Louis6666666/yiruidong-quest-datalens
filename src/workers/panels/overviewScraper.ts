/**
 * Overview Panel Scraper
 *
 * Extracts data from the App Overview page on the Meta Developer Dashboard.
 * Uses two complementary strategies:
 * 1. Network interception — capture GraphQL/API responses that power the charts
 *    to extract time series data (add-on revenue, installs, active users, avg time).
 * 2. DOM scraping — extract headline metrics (lifetime KPIs, ratings) from page text.
 *
 * Both data sources are merged; DOM data takes precedence for scalar values.
 */

import type { Page, Response } from 'playwright';
import type { Product } from '../../types/panels';
import type { PanelScrapeOptions, PanelScraper, PanelScrapeResult } from '../types';
import type { CapturedJsonResponse } from '@scraper/dashboardClient';
import { getSnapshotDate } from '@scraper/dashboardClient';
import { getAnalyticsDateRange } from '@scraper/analyticsCsvClient';
import { env } from '@config/env';
import { logger } from '@config/logger';

// ── DOM Scraping ──────────────────────────────────────────

interface OverviewDomData {
  lifetime_addon_revenue?: number;
  lifetime_installs?: number;
  lifetime_active_users?: number;
  avg_time_spent_minutes?: number;
  rating_avg?: number;
  rating_count?: number;
  rating_5?: number;
  rating_4?: number;
  rating_3?: number;
  rating_2?: number;
  rating_1?: number;
  rating_5_count?: number;
  rating_4_count?: number;
  rating_3_count?: number;
  rating_2_count?: number;
  rating_1_count?: number;
  // Paid product fields
  lifetime_copies_sold?: number;
  lifetime_app_sales_revenue?: number;
}

/**
 * Extract numeric values from the Overview page DOM.
 * Meta's overview page shows KPI cards with label/value pairs.
 */
async function scrapeOverviewFromDom(page: Page): Promise<OverviewDomData> {
  await page.waitForTimeout(3000);
  const result: OverviewDomData = {};

  try {
    const kpiData = await page.evaluate(() => {
      const data: Record<string, string> = {};
      const allText = document.body.innerText;

      // Lifetime metrics
      const lifetimeRevenueMatch = allText.match(/\$([\d,]+(?:\.\d+)?)\s*\n?\s*Lifetime add-on content revenue/i);
      if (lifetimeRevenueMatch) data['lifetime_addon_revenue'] = lifetimeRevenueMatch[1];

      const lifetimeInstallsMatch = allText.match(/([\d,]+)\s*\n?\s*Lifetime installs/i);
      if (lifetimeInstallsMatch) data['lifetime_installs'] = lifetimeInstallsMatch[1];

      const lifetimeUsersMatch = allText.match(/([\d,]+)\s*\n?\s*Lifetime active users/i);
      if (lifetimeUsersMatch) data['lifetime_active_users'] = lifetimeUsersMatch[1];

      // Paid product metrics
      const copiesSoldMatch = allText.match(/([\d,]+)\s*\n?\s*Lifetime copies sold/i);
      if (copiesSoldMatch) data['lifetime_copies_sold'] = copiesSoldMatch[1];

      const appSalesMatch = allText.match(/\$([\d,]+(?:\.\d+)?)\s*\n?\s*Lifetime app sales revenue/i);
      if (appSalesMatch) data['lifetime_app_sales_revenue'] = appSalesMatch[1];

      // Average time spent per user
      const timeMatch = allText.match(/Average time spent per user[\s\S]*?([\d.]+)\s*Minutes/i)
        || allText.match(/([\d.]+)\s*Minutes\s*\n?.*Average time spent per user/is);
      if (timeMatch) data['avg_time_spent_minutes'] = timeMatch[1];

      // App ratings — "X.X Stars"
      const ratingAvgMatch = allText.match(/([\d.]+)\s*Stars/i);
      if (ratingAvgMatch) data['rating_avg'] = ratingAvgMatch[1];

      // Rating breakdown — "87% (225)" format in the App ratings section
      const ratingsSection = allText.match(/App ratings.*?(?=Active users per country|Unit crash|Multiplayer|$)/is);
      if (ratingsSection) {
        const section = ratingsSection[0];

        // Match pairs of "pct% (count)" — e.g. "87% (225)" or "87%\n225"
        const pairs = [...section.matchAll(/(\d+(?:\.\d+)?)%\s*\(?([\d,]+)\)?/g)];
        if (pairs.length >= 5) {
          const stars = [5, 4, 3, 2, 1];
          let totalCount = 0;
          for (let i = 0; i < 5; i++) {
            data['rating_' + stars[i]] = pairs[i][1];
            const count = pairs[i][2].replace(/,/g, '');
            data['rating_' + stars[i] + '_count'] = count;
            totalCount += Number(count);
          }
          if (totalCount > 0) data['rating_count'] = String(totalCount);
        } else {
          // Fallback: just percentages
          const pcts = [...section.matchAll(/(\d+(?:\.\d+)?)%/g)].map(m => m[1]);
          if (pcts.length >= 5) {
            data['rating_5'] = pcts[0];
            data['rating_4'] = pcts[1];
            data['rating_3'] = pcts[2];
            data['rating_2'] = pcts[3];
            data['rating_1'] = pcts[4];
          }
        }

        // Also try "N ratings" text for total count if not already found
        if (!data['rating_count']) {
          const countMatch = section.match(/([\d,]+)\s*(?:ratings?|reviews?)/i);
          if (countMatch) data['rating_count'] = countMatch[1];
        }
      }

      return data;
    });

    for (const [key, value] of Object.entries(kpiData)) {
      const parsed = parseMetricValue(value);
      if (parsed !== undefined) {
        (result as any)[key] = parsed;
      }
    }
  } catch (err) {
    logger.warn(`[overview] DOM scraping error: ${err}`);
  }

  return result;
}

function parseMetricValue(value: string): number | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[$%\s,]/g, '');
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : undefined;
}

// ── Network Interception for Chart Data ───────────────────

/**
 * Intercept JSON/GraphQL responses during page load to extract
 * time series data that powers the Overview charts.
 */
async function captureOverviewResponses(
  page: Page,
  urls: string[],
): Promise<CapturedJsonResponse[]> {
  const captured: CapturedJsonResponse[] = [];

  const onResponse = async (response: Response) => {
    const url = response.url();
    const contentType = response.headers()['content-type'] ?? '';

    // Only inspect JSON-like responses from API endpoints
    if (!contentType.includes('json') && !url.includes('graphql') && !url.includes('api')) return;

    try {
      const body = await response.json();
      const bodyStr = JSON.stringify(body).substring(0, 300_000).toLowerCase();

      // Score based on relevance to overview chart data
      let score = 0;
      for (const hint of ['install', 'active', 'revenue', 'addon', 'timespent', 'time_spent', 'rating', 'insight', 'metric', 'chart', 'series']) {
        if (bodyStr.includes(hint)) score += 1;
        if (url.toLowerCase().includes(hint)) score += 1;
      }

      if (score > 0) {
        captured.push({
          url,
          method: response.request().method(),
          status: response.status(),
          contentType,
          body,
          score,
          capturedAt: new Date().toISOString(),
        });
      }
    } catch {
      // Not parseable
    }
  };

  page.on('response', onResponse);

  try {
    // Navigate to the first reachable URL
    let navigated = false;
    for (const url of urls) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
        const currentUrl = page.url().toLowerCase();
        const bodyText = await page.evaluate(() => document.body.innerText.substring(0, 500));
        if (!currentUrl.includes('/login') && !bodyText.includes('Page not found')) {
          navigated = true;
          break;
        }
      } catch {
        // Try next URL
      }
    }

    if (!navigated) {
      throw new Error('Could not navigate to overview page');
    }

    // Wait for charts to load and all API calls to complete
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.waitForTimeout(5000);
  } finally {
    page.off('response', onResponse);
  }

  return captured.sort((a, b) => b.score - a.score);
}

/**
 * Extract time series from Meta's GraphQL responses.
 *
 * Meta returns data in a nested structure:
 *   { dimensions: { end_time: <unix> }, metrics: { <field>: <value> } }
 *
 * We search for known top-level keys (e.g. "sales", "app_installs_time_series")
 * and extract the nested array of {date, value} points.
 */
function mapJsonResponses(responses: CapturedJsonResponse[]): Record<string, any> {
  // Each entry: [output_key, array of GraphQL field name hints to locate the time series array]
  const tsMappings: Array<[string, string[]]> = [
    ['ts_addon_revenue', ['sales', 'revenue', 'addon_content_revenue']],
    ['ts_installs', ['app_installs_time_series', 'installs']],
    ['ts_active_users', ['active_user_data_time_series', 'active_users']],
    ['ts_avg_time', ['time_spent_data_time_series', 'time_spent']],
    // Paid product time series
    ['ts_copies_sold', ['copies_sold', 'app_copies_sold', 'units_sold']],
    ['ts_app_sales_revenue', ['app_sales_revenue', 'app_revenue', 'base_app_revenue']],
  ];

  const result: Record<string, any> = {};

  for (const [outputKey, hints] of tsMappings) {
    for (const response of responses) {
      const series = extractMetaTimeSeries(response.body, hints);
      if (series && series.length > 0) {
        result[outputKey] = series;
        break;
      }
    }
  }

  // Extract aggregated period values and MoM from API responses
  for (const response of responses) {
    const node = (response.body as any)?.data?.node;
    if (!node) continue;

    // Period aggregated values
    if (node.app_installs_aggregated?.[0]?.metrics?.app_update_count != null) {
      result.period_installs = node.app_installs_aggregated[0].metrics.app_update_count;
    }
    if (node.active_user_data_aggregated?.nodes?.[0]?.metrics?.active_user_count != null) {
      result.period_active_users = node.active_user_data_aggregated.nodes[0].metrics.active_user_count;
    }
    if (node.sales_aggregated?.nodes?.[0]?.metrics?.revenue_usd != null) {
      result.period_addon_revenue = node.sales_aggregated.nodes[0].metrics.revenue_usd;
    }

  }

  return result;
}

/**
 * Recursively search a Meta GraphQL response body for a time series array
 * whose parent key matches one of the hints.
 * Only extracts from arrays that are direct children of hint-matched keys.
 */
function extractMetaTimeSeries(
  body: unknown,
  hints: string[],
): Array<{ date: string; value: number }> | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;

  const obj = body as Record<string, unknown>;
  const normalizedHints = hints.map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));

  for (const [key, value] of Object.entries(obj)) {
    if (!value || typeof value !== 'object') continue;

    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    const keyMatches = normalizedHints.some(hint => normalizedKey.includes(hint));

    if (keyMatches) {
      // Value could be an array directly, or an object with .nodes array
      const arr = Array.isArray(value)
        ? value
        : (value as any).nodes ?? (value as any).edges;

      if (Array.isArray(arr)) {
        const series = tryParseTimeSeriesArray(arr);
        if (series && series.length > 0) return series;
      }
    }

    // Recurse into nested objects (but not arrays — only key-matched arrays are checked)
    if (!Array.isArray(value)) {
      const found = extractMetaTimeSeries(value, hints);
      if (found) return found;
    }
  }

  return undefined;
}

/**
 * Try to parse an array of Meta GraphQL time series points.
 * Each point: { dimensions: { end_time: <unix> }, metrics: { <field>: <number> } }
 */
function tryParseTimeSeriesArray(arr: unknown[]): Array<{ date: string; value: number }> | undefined {
  if (arr.length === 0) return undefined;

  const first = arr[0];
  if (!first || typeof first !== 'object') return undefined;

  const sample = first as Record<string, any>;
  if (!sample.dimensions?.end_time || !sample.metrics) return undefined;

  const series: Array<{ date: string; value: number }> = [];

  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const point = item as Record<string, any>;
    const endTime = point.dimensions?.end_time;
    const metrics = point.metrics;

    if (typeof endTime !== 'number' || !metrics || typeof metrics !== 'object') continue;

    // Convert unix timestamp to YYYY-MM-DD
    const date = new Date(endTime * 1000).toISOString().slice(0, 10);

    // Take the first numeric metric value
    const metricValues = Object.values(metrics);
    const value = metricValues.find((v): v is number => typeof v === 'number' && Number.isFinite(v));

    if (value !== undefined) {
      series.push({ date, value });
    }
  }

  return series.length > 0 ? series : undefined;
}

function stripUndefined(data: Record<string, any>): Record<string, any> {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
}

// ── Main Scraper ──────────────────────────────────────────

export const OverviewScraper: PanelScraper = {
  name: 'overview',

  async scrape(page: Page, product: Product, options: PanelScrapeOptions = {}): Promise<PanelScrapeResult> {
    const start = Date.now();
    const range = getAnalyticsDateRange(options.dateRange);

    try {
      // Build URL with date range params so Meta's API returns data for the requested period
      const dateParams = new URLSearchParams({
        start: range.startDate,
        end: range.endExclusiveDate,
        preset: 'custom',
      }).toString();
      const pid = encodeURIComponent(product.id);
      const urlCandidates = [
        `https://developers.meta.com/horizon/manage/applications/${pid}/analytics/?${dateParams}`,
        `https://developers.meta.com/horizon/manage/applications/${pid}/overview?${dateParams}`,
      ];

      // Step 1: Navigate with network interception to capture API responses
      const captured = await captureOverviewResponses(page, urlCandidates);
      logger.info(`[overview] Captured ${captured.length} API responses`);

      // Save diagnostic capture if enabled
      if (env.SCRAPER_CAPTURE_DIAGNOSTICS && captured.length > 0) {
        const fs = await import('fs');
        const path = await import('path');
        const captureDir = env.SCRAPER_CAPTURE_DIR;
        fs.mkdirSync(captureDir, { recursive: true });
        const filepath = path.join(captureDir, `overview_api_${Date.now()}.json`);
        fs.writeFileSync(filepath, JSON.stringify(captured.slice(0, 20), null, 2), 'utf8');
        logger.info(`[overview] API capture saved: ${filepath}`);
      }

      // Take diagnostic screenshot
      await page.screenshot({
        path: `data/screenshots/overview-scrape-${Date.now()}.png`,
        fullPage: true,
      }).catch(() => undefined);

      // Step 2: DOM scraping for headline metrics
      const domData = await scrapeOverviewFromDom(page);

      // Step 3: Extract time series from captured API responses
      // Trim to the requested date range — Meta's API returns ~30 days regardless
      const apiData = stripUndefined(mapJsonResponses(captured));
      for (const key of ['ts_addon_revenue', 'ts_installs', 'ts_active_users', 'ts_avg_time', 'ts_copies_sold', 'ts_app_sales_revenue'] as const) {
        if (Array.isArray(apiData[key])) {
          apiData[key] = (apiData[key] as Array<{ date: string; value: number }>)
            .filter(p => p.date >= range.startDate && p.date <= range.endDate);
        }
      }

      const domFieldCount = Object.keys(domData).filter(k => (domData as any)[k] !== undefined).length;
      const apiFieldCount = Object.keys(apiData).length;

      logger.info(`[overview] DOM fields: ${domFieldCount}, API time-series: ${apiFieldCount}`);

      // Merge: DOM data for scalars, API data for time series
      const merged = { ...apiData, ...domData };
      const totalFields = Object.keys(merged).length;

      if (totalFields === 0) {
        return {
          panel: 'overview',
          success: false,
          error: `No overview metrics found. DOM: ${domFieldCount}, API: ${apiFieldCount}. URL: ${page.url()}`,
          duration_ms: Date.now() - start,
        };
      }

      return {
        panel: 'overview',
        success: true,
        data: {
          product_id: product.id,
          snapshot_date: range.snapshotDate ?? getSnapshotDate(),
          period_days: range.periodDays ?? env.SCRAPER_PERIOD_DAYS,
          ...merged,
        },
        duration_ms: Date.now() - start,
      };
    } catch (err) {
      return {
        panel: 'overview',
        success: false,
        error: err instanceof Error ? err.message : String(err),
        duration_ms: Date.now() - start,
      };
    }
  },
};
