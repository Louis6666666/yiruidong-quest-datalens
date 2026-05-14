/**
 * Panel Scraper Interface
 *
 * Each panel (overview, funnel, revenue, etc.) implements this interface.
 * The actual scraping logic will be provided per-panel — this is the extension point
 * where panel-specific data extraction gets plugged in.
 */

import type { BrowserContext, Page } from 'playwright';
import type { PanelName, Product } from '../types/panels';
import type { AnalyticsDateRangeInput, CsvDownload, FunnelAttribution } from '@scraper/analyticsCsvClient';

/**
 * Raw data extracted from Meta Dashboard for one panel.
 * Structure varies per panel — the scraper fills this with parsed page data.
 */
export type PanelRawData = Record<string, any>;

/**
 * Result from scraping a single panel.
 */
export interface PanelScrapeResult {
  panel: PanelName;
  success: boolean;
  data?: PanelRawData;
  /** Original CSV downloads for raw archival */
  downloads?: CsvDownload[];
  error?: string;
  duration_ms?: number;
}

export interface PanelScrapeOptions {
  dateRange?: AnalyticsDateRangeInput;
  funnelAttribution?: FunnelAttribution;
}

/**
 * PanelScraper — one instance per panel type.
 *
 * Implementations:
 * - navigate to the correct section of Meta Dashboard
 * - extract data from the page
 * - return structured raw data ready for model.upsert()
 */
export interface PanelScraper {
  /** Panel name identifier */
  readonly name: PanelName;

  /**
   * Scrape this panel's data from the Meta Dashboard.
   *
   * @param page - Authenticated Playwright page already on the product dashboard
   * @param product - Product metadata, including Meta App ID and optional organization slug.
   * @returns Extracted panel data
   */
  scrape(page: Page, product: Product, options?: PanelScrapeOptions): Promise<PanelScrapeResult>;
}

/**
 * Per-panel summary status for full-backfill escalation logic.
 *   completed              — every unit in this panel succeeded
 *   partial                — some succeeded, some failed
 *   skipped_after_failures — escalation kicked in (N consecutive unit fails);
 *                            remaining units in this panel were not attempted
 *   skipped_all_failed     — every unit failed (no useful data persisted)
 */
export type PanelStatus = 'completed' | 'partial' | 'skipped_after_failures' | 'skipped_all_failed';

/**
 * One recorded failure point, for visibility + future debugging.
 */
export interface FailurePoint {
  panel: PanelName;
  attribution?: string;
  date?: string;        // snapshot_date / endDate of the failed unit
  reason: string;       // short tag: 'page_unavailable' | 'rate_limited' | 'persist_refused' | 'exception' | 'escalation_skip'
  detail?: string;      // short error message
}

/**
 * Full scraping run result for one product.
 */
export interface ProductScrapeResult {
  productId: string;
  runId: string;
  status: 'success' | 'partial' | 'failed';
  panels: PanelScrapeResult[];
  totalDuration_ms: number;
  error?: string;
  /** Per-panel summary (full-backfill path populates; legacy paths may omit). */
  panelStatus?: Record<string, PanelStatus>;
  /** Detailed failure list — same data the operator would want to see in the progress file. */
  failurePoints?: FailurePoint[];
}
