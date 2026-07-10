/**
 * Engagement Panel Scraper
 *
 * Extracts data from Panel 5 (User Engagement) on the Meta Dashboard.
 * Data includes: active users, time spent, growth metrics, retention cohorts.
 */

import type { Page } from 'playwright';
import type { Product } from '../../types/panels';
import type { PanelScrapeOptions, PanelScraper, PanelScrapeResult } from '../types';
import { downloadEngagementCsvs, getAnalyticsDateRange } from '@scraper/analyticsCsvClient';
import { RateLimitError } from '@scraper/rateLimit';
import { firstNumber, scrapeCapturedPanel } from './shared';
import { mapEngagementCsv } from './csvMappers';
import { engagementScalarsFromKpis } from './kpiScalars';

export const EngagementScraper: PanelScraper = {
  name: 'engagement',

  async scrape(page: Page, product: Product, options: PanelScrapeOptions = {}): Promise<PanelScrapeResult> {
    const start = Date.now();

    try {
      const range = getAnalyticsDateRange(options.dateRange);
      const result = await downloadEngagementCsvs(page, product, options.dateRange);
      const csvData = mapEngagementCsv(result.downloads);
      const kpiScalars = engagementScalarsFromKpis(result.kpis);
      return {
        panel: 'engagement',
        success: true,
        data: {
          product_id: product.id,
          snapshot_date: range.snapshotDate,
          period_days: range.periodDays,
          ...csvData,
          // Period-level Engagement metrics are de-duplicated Meta KPIs.
          // Do not derive WAU/MAU/retained/resurrected by summing daily CSVs.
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

    return scrapeCapturedPanel(page, product, 'engagement', responses => ({
      active_users: firstNumber(responses, ['activeUsers', 'monthlyActiveUsers', 'dailyActiveUsers']),
      avg_time_per_user_minutes: firstNumber(responses, ['avgTimePerUserMinutes', 'averageTimePerUser', 'timePerUser']),
      avg_time_per_session_minutes: firstNumber(responses, ['avgTimePerSessionMinutes', 'averageTimePerSession', 'timePerSession']),
    }), options);
  },
};
