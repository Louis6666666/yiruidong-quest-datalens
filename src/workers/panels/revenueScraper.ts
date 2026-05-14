/**
 * Revenue Panel Scraper
 *
 * Extracts data from Panel 3 (Revenue) on the Meta Dashboard.
 * Data includes: total/addon/app revenue, entitlements, refunds, addon items breakdown.
 */

import type { Page } from 'playwright';
import type { Product } from '../../types/panels';
import type { PanelScrapeOptions, PanelScraper, PanelScrapeResult } from '../types';
import { downloadRevenueCsvs, getAnalyticsDateRange } from '@scraper/analyticsCsvClient';
import { RateLimitError } from '@scraper/rateLimit';
import { firstNumber, scrapeCapturedPanel } from './shared';
import { mapRevenueCsv } from './csvMappers';

export const RevenueScraper: PanelScraper = {
  name: 'revenue',

  async scrape(page: Page, product: Product, options: PanelScrapeOptions = {}): Promise<PanelScrapeResult> {
    const start = Date.now();

    try {
      const range = getAnalyticsDateRange(options.dateRange);
      const result = await downloadRevenueCsvs(page, product, options.dateRange);
      return {
        panel: 'revenue',
        success: true,
        data: {
          product_id: product.id,
          snapshot_date: range.snapshotDate,
          period_days: range.periodDays,
          ...mapRevenueCsv(result.downloads),
          kpis: result.kpis,
        },
        downloads: result.downloads,
        duration_ms: Date.now() - start,
      };
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      if (err instanceof Error && err.name === 'PageUnavailableError') throw err;
      // Fall back to dashboard JSON capture below.
    }

    return scrapeCapturedPanel(page, product, 'revenue', responses => ({
      total_revenue: firstNumber(responses, ['totalRevenue', 'revenue']),
      addon_revenue: firstNumber(responses, ['addonRevenue', 'iapRevenue', 'addOnRevenue']),
      app_sales_revenue: firstNumber(responses, ['appSalesRevenue', 'appRevenue', 'baseAppRevenue']),
      total_entitlements: firstNumber(responses, ['totalEntitlements', 'entitlements']),
      total_refunds: firstNumber(responses, ['totalRefunds', 'refunds']),
    }), options);
  },
};
