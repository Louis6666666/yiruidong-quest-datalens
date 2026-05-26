/**
 * Funnel Panel Scraper
 *
 * Extracts data from Panel 2 (Funnel) on the Meta Dashboard.
 * Data includes: reach, clicks, conversions, wishlist, surface breakdown, conversion rates.
 */

import type { Page } from 'playwright';
import type { Product } from '../../types/panels';
import type { PanelScrapeOptions, PanelScraper, PanelScrapeResult } from '../types';
import { downloadFunnelCsvs, getAnalyticsDateRange } from '@scraper/analyticsCsvClient';
import type { ChartKpi } from '@scraper/analyticsCsvClient';
import { RateLimitError } from '@scraper/rateLimit';
import { firstNumber, scrapeCapturedPanel } from './shared';
import { mapFunnelCsv } from './csvMappers';

function kpiNumeric(kpis: ChartKpi[], label: string): number | undefined {
  const hit = kpis.find(k => k.label === label);
  return hit?.numeric ?? undefined;
}

export const FunnelScraper: PanelScraper = {
  name: 'funnel',

  async scrape(page: Page, product: Product, options: PanelScrapeOptions = {}): Promise<PanelScrapeResult> {
    const start = Date.now();

    try {
      const range = getAnalyticsDateRange(options.dateRange);
      const attribution = options.funnelAttribution ?? 'last-touch surface';
      const result = await downloadFunnelCsvs(page, product, {
        dateRange: options.dateRange,
        attribution,
      });
      const isMonthly = range.periodDays >= 28;
      // Monthly path: scalar columns come straight from DOM KPI numerics,
      // since there are no CSVs to derive them from. mapFunnelCsv early-
      // returns on empty downloads (just sets attribution); we layer the
      // KPI-derived scalars on top.
      const monthlyScalars = isMonthly ? {
        reach: kpiNumeric(result.kpis, 'funnel_kpi_reach'),
        clicks: kpiNumeric(result.kpis, 'funnel_kpi_clicks'),
        conversions: kpiNumeric(result.kpis, 'funnel_kpi_conversions'),
        wishlist_adds: kpiNumeric(result.kpis, 'funnel_kpi_app_adds_to_wishlist'),
      } : {};
      return {
        panel: 'funnel',
        success: true,
        data: {
          product_id: product.id,
          snapshot_date: range.snapshotDate,
          period_days: range.periodDays,
          ...mapFunnelCsv(result.downloads, attribution),
          ...monthlyScalars,
          kpis: result.kpis,
        },
        downloads: result.downloads,
        duration_ms: Date.now() - start,
      };
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      // PageUnavailableError = Meta showed an explicit error page (Unable to
      // Load Content / 404 / etc). Re-throw so the orchestrator's escalation
      // logic counts this toward the consecutive-fail budget instead of
      // silently falling back to dashboard JSON capture (which would also
      // hit the same dead page and waste another ~60s).
      const errName = err instanceof Error ? err.name : '';
      if (errName === 'PageUnavailableError') throw err;
      // Fall back to dashboard JSON capture below.
    }

    return scrapeCapturedPanel(page, product, 'funnel', responses => ({
      attribution: options.funnelAttribution ?? 'last-touch surface',
      delay_days: 3,
      reach: firstNumber(responses, ['reach']),
      clicks: firstNumber(responses, ['clicks', 'click']),
      conversions: firstNumber(responses, ['conversions', 'conversion']),
      wishlist_adds: firstNumber(responses, ['wishlistAdds', 'wishlistAdditions', 'wishlist']),
      reach_to_click_rate: firstNumber(responses, ['reachToClickRate', 'reachClickRate', 'clickThroughRate']),
      click_to_conversion_rate: firstNumber(responses, ['clickToConversionRate', 'conversionRate']),
      reach_to_conversion_rate: firstNumber(responses, ['reachToConversionRate']),
      active_wishlists: firstNumber(responses, ['activeWishlists']),
      wishlist_additions: firstNumber(responses, ['wishlistAdditions']),
      wishlist_purchases: firstNumber(responses, ['wishlistPurchases']),
      wishlist_deletions: firstNumber(responses, ['wishlistDeletions']),
    }), options);
  },
};
