/**
 * Weekly orchestrator — all products × prior week, isolated from the legacy
 * ScrapingWorker path.
 *
 * Not yet wired into the launchd scheduler. Run via:
 *   ts-node -r tsconfig-paths/register src/weekly/main.ts
 *   ts-node -r tsconfig-paths/register src/weekly/main.ts --product <id>
 *   ts-node -r tsconfig-paths/register src/weekly/main.ts --product <id> --start <YYYY-MM-DD> --end <YYYY-MM-DD>
 *
 * Faithful to scrapingWorker.runForProduct + scrapeFunnelAttributions semantics
 * (panel priority, product-type matrix, scraper_flags, last-touch cutoff,
 * cooldown checks between products + between panels). Simplifications vs
 * production:
 *   - No collection_runs row created (sets runId = `weekly-iso-…`).
 *   - No backfillProgress JSON updates.
 *   - No productDateRanges variant (that's the lifecycle path).
 *   - No monthly branch (that's the monthly path).
 *   - Failure decision delegated to weekly/policy.ts instead of inline.
 */

import { logger } from '@config/logger';
import { AuthService } from '@services/authService';
import { CookieManager } from '@meta/cookieManager';
import { getBrowserContext } from '@meta/browser';
import { assertNotCoolingDown } from '@meta/pacing';
import { humanPause } from './pacing';
import { RateLimitError } from '@meta/rateLimit';
import { PageUnavailableError } from '@meta/pageState';
import { getAnalyticsDateRange, type AnalyticsDateRangeInput } from '@meta/urls';
import { ProductModel } from '@models/productModel';
import { isPanelAllowed } from '@workers/productPanelMatrix';
import {
  getProductProfile,
  isPanelApplicable,
  resolveFirstSnapshot,
  LAST_TOUCH_GLOBAL_AVAILABLE_FROM,
  type ProductProfile,
} from '@products/index';
import type { Product } from '../types/panels';
import type { PanelScraper, PanelScrapeResult } from './types';
import type { FunnelAttribution } from '@scraper/analyticsCsvClient';
import { OverviewScraper } from './scrapers/overviewScraper';
import { EngagementScraper } from './scrapers/engagementScraper';
import { RevenueScraper } from './scrapers/revenueScraper';
import { FunnelScraper } from './scrapers/funnelScraper';
import { AddonContentScraper } from './scrapers/addonContentScraper';
import { persistWeeklyPanel } from './persister';
import { decideFailureAction } from './policy';

// Panel order — see scrapingWorker.ts comment on PANEL_PRIORITY rationale.
const PANEL_ORDER: PanelScraper[] = [
  OverviewScraper, EngagementScraper, RevenueScraper, FunnelScraper, AddonContentScraper,
];

/** Map scraper.name (PanelName) → ProductProfile.panels key. */
function panelKey(name: string): keyof ProductProfile['panels'] | null {
  switch (name) {
    case 'overview': return 'overview';
    case 'revenue': return 'revenue';
    case 'addon_content': return 'addon';
    case 'engagement': return 'engagement';
    case 'funnel': return 'funnel';
    default: return null;
  }
}

export interface WeeklyRunOptions {
  productIds?: string[];
  dateRange?: AnalyticsDateRangeInput;
  funnelAttributions?: FunnelAttribution[];
  /** Restrict to a subset of panels (by panel.name). Empty/undefined = all. */
  panels?: string[];
}

export interface WeeklyPanelResult {
  panel: string;
  attribution?: string;
  success: boolean;
  error?: string;
  durationMs: number;
}

export interface WeeklyProductResult {
  productId: string;
  productName?: string;
  panels: WeeklyPanelResult[];
  status: 'success' | 'partial' | 'failed';
  totalDurationMs: number;
}

export async function runWeekly(opts: WeeklyRunOptions = {}): Promise<WeeklyProductResult[]> {
  const range = getAnalyticsDateRange(opts.dateRange);

  // Auth check (DB-level; skipping the cookie-validation HTTP probe to keep
  // the dry-run side-effect free).
  const authStatus = await AuthService.getStatus();
  if (!authStatus.loggedIn) {
    throw new Error('[weekly] auth not valid; run manual-login.ts to refresh cookies');
  }

  const cookies = CookieManager.load();
  if (!cookies) throw new Error('[weekly] no cookies available despite valid auth status');

  const allProducts = ProductModel.findAll();
  const products: Product[] = opts.productIds?.length
    ? allProducts.filter(p => opts.productIds!.includes(p.id))
    : allProducts;

  if (!products.length) {
    logger.warn('[weekly] no matching products');
    return [];
  }

  logger.info(`[weekly] start: ${products.length} products, ${range.startDate}..${range.endDate}`);

  // Manage browser context manually (instead of withScrapeSession) so we can
  // leave the browser open on unexpected anomaly for operator inspection —
  // per memory `feedback_never_close_browser_debug`. Clean exit closes it.
  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  const out: WeeklyProductResult[] = [];
  let cleanExit = true;
  try {
    for (let i = 0; i < products.length; i += 1) {
      const product = products[i];
      if (i > 0) {
        try {
          assertNotCoolingDown();
        } catch (err) {
          if (err instanceof RateLimitError) {
            logger.warn(`[weekly] cooldown after ${products[i - 1].name ?? products[i - 1].id}; halting remaining ${products.length - i} products (clean exit)`);
            break;
          }
          cleanExit = false;
          logger.error(`[weekly] unexpected error in cooldown check: ${err instanceof Error ? err.message : err}`);
          break;
        }
        await humanPause('product', `→ ${product.name ?? product.id}`);
      }
      try {
        const r = await runOneProduct(page, product, opts);
        out.push(r);
      } catch (err) {
        cleanExit = false;
        logger.error(`[weekly] uncaught product-level error for ${product.id}: ${err instanceof Error ? err.message : err}`);
        break;
      }
    }
  } finally {
    if (cleanExit) {
      await page.close().catch(() => undefined);
      await context.close().catch(() => undefined);
      logger.info('[weekly] browser context closed (clean exit)');
    } else {
      logger.warn('[weekly] anomaly — leaving browser open for inspection (close manually when done)');
    }
  }
  const ok = out.filter(r => r.status === 'success').length;
  logger.info(`[weekly] complete: ${ok}/${out.length} products fully successful`);
  return out;
}

async function runOneProduct(
  page: import('playwright').Page,
  product: Product,
  opts: WeeklyRunOptions,
): Promise<WeeklyProductResult> {
  assertNotCoolingDown();
  const productId = product.id;
  const start = Date.now();
  const { snapshotDate } = getAnalyticsDateRange(opts.dateRange);
  const runId = `weekly-iso-${snapshotDate}-${productId}-${Date.now()}`;
  const profile = getProductProfile(productId);
  if (!profile) {
    logger.warn(`[${productId}] no ProductProfile registered; falling back to product_type matrix + DB scraper_flags`);
  }

  const applicable = PANEL_ORDER.filter(s => {
    if (opts.panels?.length && !opts.panels.includes(s.name)) {
      return false;
    }

    // Profile-driven path (preferred). Skips panels declared unavailable
    // (e.g. revenue/addon for free_referral, addon for skip-flagged paid),
    // and skips weeks before the per-panel firstSnapshot floor.
    if (profile) {
      const key = panelKey(s.name);
      if (key) {
        if (!isPanelApplicable(profile, key)) {
          logger.info(`[${productId}] skip ${s.name}: ProductProfile.panels.${key}.unavailable=true`);
          return false;
        }
        if (key === 'addon' && profile.behavior?.skipAddonContent) {
          logger.info(`[${productId}] skip addon_content: ProductProfile.behavior.skipAddonContent=true`);
          return false;
        }
        const first = resolveFirstSnapshot(profile, key);
        if (first && snapshotDate < first) {
          logger.info(`[${productId}] skip ${s.name}: snapshot ${snapshotDate} < firstSnapshot ${first}`);
          return false;
        }
      }
      return true;
    }

    // Legacy fallback for unregistered products (or new products before
    // their profile file is created). Drops to the older product_type +
    // scraper_flags matrix; loses per-panel firstSnapshot enforcement.
    if (!isPanelAllowed(product.product_type, s.name)) {
      logger.info(`[${productId}] skip ${s.name}: not allowed for product_type=${product.product_type}`);
      return false;
    }
    if (s.name === 'addon_content' && product.scraper_flags?.skip_addon_content) {
      logger.info(`[${productId}] skip addon_content: scraper_flags.skip_addon_content=true`);
      return false;
    }
    return true;
  });

  const panelResults: WeeklyPanelResult[] = [];

  for (let i = 0; i < applicable.length; i += 1) {
    const scraper = applicable[i];
    if (i > 0) {
      try {
        assertNotCoolingDown();
      } catch (err) {
        logger.warn(`[${productId}] cooldown engaged mid-product; halting remaining panels`);
        panelResults.push({
          panel: scraper.name,
          success: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: 0,
        });
        break;
      }
      await humanPause('panel', `${productId} → ${scraper.name}`);
    }

    const panelStart = Date.now();
    try {
      logger.info(`[${productId}] scraping ${scraper.name}`);
      const scrapeResults = scraper.name === 'funnel'
        ? await scrapeFunnelAttributions(page, product, scraper, opts)
        : [await scraper.scrape(page, product, { dateRange: opts.dateRange })];

      for (const r of scrapeResults) {
        const attribution = (r.data as any)?.attribution as string | undefined;
        if (!r.success || !r.data) {
          panelResults.push({
            panel: scraper.name,
            attribution,
            success: false,
            error: r.error,
            durationMs: Date.now() - panelStart,
          });
          continue;
        }
        const persisted = persistWeeklyPanel(r, runId);
        panelResults.push({
          panel: scraper.name,
          attribution,
          success: persisted.success,
          error: persisted.error,
          durationMs: Date.now() - panelStart,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PageUnavailableError) {
        logger.warn(`[${productId}] ${scraper.name} fast-failed: ${msg}`);
      } else {
        logger.error(`[${productId}] ${scraper.name} failed: ${msg}`);
      }
      panelResults.push({ panel: scraper.name, success: false, error: msg, durationMs: Date.now() - panelStart });
      const action = decideFailureAction(err);
      if (action === 'halt-product' || action === 'halt-batch') {
        logger.warn(`[${productId}] policy halt-product after ${scraper.name}: ${msg}`);
        break;
      }
    }
  }

  const totalDuration = Date.now() - start;
  const successCount = panelResults.filter(r => r.success).length;
  const status: WeeklyProductResult['status'] =
    successCount === 0 ? 'failed' :
    successCount < panelResults.length ? 'partial' : 'success';
  logger.info(`[${productId}] weekly ${status}: ${successCount}/${panelResults.length} in ${totalDuration}ms`);

  return {
    productId,
    productName: product.name,
    panels: panelResults,
    status,
    totalDurationMs: totalDuration,
  };
}

async function scrapeFunnelAttributions(
  page: import('playwright').Page,
  product: Product,
  scraper: PanelScraper,
  opts: WeeklyRunOptions,
): Promise<PanelScrapeResult[]> {
  // Floor filter applies only to the IMPLICIT default. When the caller passed
  // funnelAttributions explicitly (e.g. CLI --funnel-attribution last-touch),
  // honor it as-is so test runs can exercise pre-cutoff weeks on purpose.
  const explicit = !!opts.funnelAttributions?.length;
  const requested: FunnelAttribution[] = explicit
    ? opts.funnelAttributions!
    : ['last-touch surface', 'event surface'];
  const range = getAnalyticsDateRange(opts.dateRange);
  const { snapshotDate } = range;
  const isMonthly = range.periodDays >= 28;
  const profile = getProductProfile(product.id);
  const attrs = requested.filter(a => {
    if (explicit) return true;
    // Monthly: last-touch attribution is deferred per operator policy until
    // Meta backfills monthly last-touch (memory `feedback_monthly_no_csv`).
    // Skip at the orchestrator level so the partial count is honest — the
    // collector also early-returns empty on this combination.
    if (isMonthly && a === 'last-touch surface') {
      logger.info(`[${product.id}] skip last-touch funnel — monthly policy`);
      return false;
    }
    // Profile-driven per-attribution floor when available (e.g. last-touch
    // = 2025-12-01 for most products, event-surface = product's own first
    // snapshot). Falls back to the global last-touch floor for unregistered
    // products so behavior matches the old constant.
    const floor = profile
      ? resolveFirstSnapshot(profile, 'funnel', a)
      : (a === 'last-touch surface' ? LAST_TOUCH_GLOBAL_AVAILABLE_FROM : undefined);
    if (floor && snapshotDate < floor) {
      logger.info(`[${product.id}] skip ${a} funnel — pre-cutoff (${snapshotDate} < ${floor})`);
      return false;
    }
    return true;
  });
  const results: PanelScrapeResult[] = [];
  for (const funnelAttribution of attrs) {
    results.push(await scraper.scrape(page, product, { dateRange: opts.dateRange, funnelAttribution }));
  }
  return results;
}
