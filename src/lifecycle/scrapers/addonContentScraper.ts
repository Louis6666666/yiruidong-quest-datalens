/**
 * Add-on Content Panel Scraper
 *
 * Extracts data from Panel 4 (Add-on Content) on the Meta Dashboard.
 * Data includes: addon revenue, entitlements, ARPU/ARPPU, source breakdown, item details.
 */

import type { Page } from 'playwright';
import type { Product } from '../../types/panels';
import type { PanelScrapeOptions, PanelScraper, PanelScrapeResult } from '../types';
import { downloadAddonContentCsvs, getAnalyticsDateRange } from '@scraper/analyticsCsvClient';
import { RateLimitError } from '@scraper/rateLimit';
import { firstNumber, scrapeCapturedPanel } from './shared';
import { mapAddonContentCsv } from './csvMappers';
import { addonScalarsFromKpis } from '@workers/panels/kpiScalars';

export const AddonContentScraper: PanelScraper = {
  name: 'addon_content',

  async scrape(page: Page, product: Product, options: PanelScrapeOptions = {}): Promise<PanelScrapeResult> {
    const start = Date.now();

    try {
      const range = getAnalyticsDateRange(options.dateRange);
      const result = await downloadAddonContentCsvs(page, product, options.dateRange);
      const csvData = mapAddonContentCsv(result.downloads);
      const kpiScalars = addonScalarsFromKpis(result.kpis);
      return {
        panel: 'addon_content',
        success: true,
        data: {
          product_id: product.id,
          snapshot_date: range.snapshotDate,
          period_days: range.periodDays,
          ...csvData,
          ...kpiScalars,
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

    return scrapeCapturedPanel(page, product, 'addon_content', responses => ({
      total_revenue: firstNumber(responses, ['totalRevenue', 'addonRevenue', 'addOnRevenue']),
      total_entitlements: firstNumber(responses, ['totalEntitlements', 'entitlements']),
      arpu: firstNumber(responses, ['arpu']),
      arppu: firstNumber(responses, ['arppu']),
    }), options);
  },
};
