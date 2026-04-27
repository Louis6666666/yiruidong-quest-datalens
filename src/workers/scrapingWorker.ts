/**
 * Scraping Worker — Main Orchestrator
 *
 * Coordinates the full data collection pipeline:
 * 1. Verify auth session is valid
 * 2. Load cookies → create browser context
 * 3. Navigate to product dashboard
 * 4. Run registered panel scrapers
 * 5. Persist results via persister
 * 6. Track collection run status
 */

import { logger } from '@config/logger';
import { AuthService } from '@services/authService';
import { CookieManager } from '@scraper/cookieManager';
import { getBrowserContext, newPage, closeBrowser } from '@scraper/browser';
import { CollectionRunModel } from '@models/collectionRunModel';
import { getAllScrapers, getRegisteredPanels } from './registry';
import { persistPanelData } from './persister';
import type { PanelScrapeResult, ProductScrapeResult } from './types';
import type { PanelName, Product } from '../types/panels';
import type { AnalyticsDateRangeInput, FunnelAttribution } from '@scraper/analyticsCsvClient';

export interface WorkerRunOptions {
  /** Specific panels to scrape (default: all registered) */
  panels?: PanelName[];
  /** Specific product IDs to scrape (default: all products) */
  productIds?: string[];
  /** Manual analytics date range. Defaults to previous complete natural week. */
  dateRange?: AnalyticsDateRangeInput;
  /** Funnel attribution scopes to collect. */
  funnelAttributions?: FunnelAttribution[];
  /** Skip auth check (used by backfill after pre-validating session). */
  skipAuthCheck?: boolean;
}

export const ScrapingWorker = {
  /**
   * Run a scraping job for one or more products.
   */
  async run(options: WorkerRunOptions = {}): Promise<ProductScrapeResult[]> {
    const { panels, productIds } = options;
    const registeredPanels = getRegisteredPanels();
    const targetPanels = panels?.length ? panels.filter(p => registeredPanels.includes(p)) : registeredPanels;

    if (targetPanels.length === 0) {
      logger.warn('ScrapingWorker: no panels to scrape (none registered or none matched filter)');
      return [];
    }

    // Step 1: Verify auth (skip if caller already validated)
    if (!options.skipAuthCheck) {
      const authStatus = await AuthService.getStatus();
      if (!authStatus.loggedIn) {
        logger.warn('ScrapingWorker: not logged in, aborting job');
        return [];
      }
    }

    // Step 2: Load cookies and create browser context
    const cookies = CookieManager.load();
    if (!cookies) {
      logger.error('ScrapingWorker: no cookies available despite valid auth status');
      return [];
    }

    const context = await getBrowserContext(cookies as any);
    const page = await newPage(context);

    // Step 3: Get products to scrape
    const { ProductModel } = await import('@models/productModel');
    const products: Product[] = productIds?.length
      ? productIds.map(id => ProductModel.findById(id)).filter((product): product is Product => Boolean(product))
      : ProductModel.findAll();

    if (products.length === 0) {
      logger.warn('ScrapingWorker: no products found to scrape');
      return [];
    }

    logger.info(`ScrapingWorker starting: ${products.length} products × ${targetPanels.length} panels`);

    // Step 4: Run scrapers per product
    const results: ProductScrapeResult[] = [];
    const scrapers = getAllScrapers().filter(s => targetPanels.includes(s.name));

    for (const product of products) {
      const runResult = await this.runForProduct(page, product, scrapers, options);
      results.push(runResult);
    }

    // Step 5: Cleanup
    await page.close();

    logger.info(`ScrapingWorker complete: ${results.length} products processed`);
    return results;
  },

  /**
   * Run all scrapers for a single product.
   */
  async runForProduct(
    page: import('playwright').Page,
    product: Product,
    scrapers: import('./types').PanelScraper[],
    options: WorkerRunOptions = {},
  ): Promise<ProductScrapeResult> {
    const productId = product.id;
    const runStart = Date.now();
    const run = CollectionRunModel.create({
      product_id: productId,
      panels: scrapers.map(s => s.name),
    });

    logger.info(`[${productId}] Collection run ${run.id} started (${scrapers.length} panels)`);

    // Filter out panels that don't apply to this product type.
    // Panel matrix by product_type:
    //   paid:          overview, funnel, revenue (full), engagement, addon_content
    //   free_iap:      overview, funnel, revenue (no app_sales/refunds/copies), engagement, addon_content
    //   free_referral: overview, funnel, engagement  (NO revenue, NO addon_content)
    const applicableScrapers = scrapers.filter(s => {
      if (product.product_type === 'free_referral' && (s.name === 'revenue' || s.name === 'addon_content')) {
        logger.info(`[${productId}] Skipping ${s.name} panel (free_referral product)`);
        return false;
      }
      return true;
    });

    const panelResults: PanelScrapeResult[] = [];

    for (const scraper of applicableScrapers) {
      try {
        logger.info(`[${productId}] Scraping panel: ${scraper.name}`);
        const results = scraper.name === 'funnel'
          ? await this.scrapeFunnelAttributions(page, product, scraper, options)
          : [await scraper.scrape(page, product, { dateRange: options.dateRange })];
        panelResults.push(...results);

        // Persist immediately after each panel
        for (const result of results) {
          if (result.success && result.data) {
            persistPanelData(result, run.id);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[${productId}] Panel ${scraper.name} failed`, { msg });
        panelResults.push({
          panel: scraper.name,
          success: false,
          error: msg,
          duration_ms: Date.now() - runStart,
        });
      }
    }

    const successCount = panelResults.filter(r => r.success).length;
    const totalDuration = Date.now() - runStart;
    const status = successCount === 0 ? 'failed'
      : successCount < panelResults.length ? 'partial'
      : 'success';

    CollectionRunModel.complete(run.id, status,
      status === 'failed' ? 'All panels failed' : undefined);

    logger.info(
      `[${productId}] Run ${run.id} ${status}: ${successCount}/${panelResults.length} panels in ${totalDuration}ms`,
    );

    return {
      productId,
      runId: run.id,
      status,
      panels: panelResults,
      totalDuration_ms: totalDuration,
    };
  },

  async scrapeFunnelAttributions(
    page: import('playwright').Page,
    product: Product,
    scraper: import('./types').PanelScraper,
    options: WorkerRunOptions,
  ): Promise<PanelScrapeResult[]> {
    const attributions: FunnelAttribution[] = options.funnelAttributions?.length
      ? options.funnelAttributions
      : ['last-touch surface', 'event surface'];

    const results: PanelScrapeResult[] = [];
    for (const funnelAttribution of attributions) {
      results.push(await scraper.scrape(page, product, {
        dateRange: options.dateRange,
        funnelAttribution,
      }));
    }
    return results;
  },
};
