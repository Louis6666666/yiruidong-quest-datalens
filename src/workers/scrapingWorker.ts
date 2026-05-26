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
import { getDb } from '@config/database';
import { AuthService } from '@services/authService';
import { AuthSessionModel } from '@models/authSessionModel';
import { CookieManager } from '@scraper/cookieManager';
import { withScrapeSession } from '@scraper/browser';
import { CollectionRunModel } from '@models/collectionRunModel';
import { OverviewModel } from '@models/overviewModel';
import { FunnelModel } from '@models/funnelModel';
import { RevenueModel } from '@models/revenueModel';
import { AddonContentModel } from '@models/addonContentModel';
import { EngagementModel } from '@models/engagementModel';
import { ProductModel } from '@models/productModel';
import { getAllScrapers, getRegisteredPanels } from './registry';
import { persistPanelData } from './persister';
import { isPanelAllowed } from './productPanelMatrix';
import { assertNotCoolingDown, assertNotInProtectedRecovery, humanPause, setCooldown } from '@scraper/pacing';
import { RateLimitError } from '@scraper/rateLimit';
import { PageUnavailableError } from '@scraper/pageState';
import { pauseOnErrorIfEnabled } from '@scraper/debugPause';
import { updateProgress, recordSuccess, recordError, resetProgress } from './backfillProgress';
import type { PanelScrapeResult, ProductScrapeResult } from './types';
import type { PanelName, Product } from '../types/panels';
import { getAnalyticsDateRange, type AnalyticsDateRangeInput, type FunnelAttribution } from '@scraper/analyticsCsvClient';

/**
 * Global last-touch floor: only fetch last-touch attribution for weeks
 * whose snapshot_date is on/after 2025-12-01. Earlier dates either return
 * a last-30-days fallback (pre-2025-11-11) or asymmetric per-product
 * partial data through the 2025-11 transitional window — both pollute the
 * DB. Operator policy 2026-05-12: keep one clean global floor instead of
 * per-product first-available tracking.
 */
const LAST_TOUCH_DATA_AVAILABLE_FROM = '2025-12-01';
import type { ProductDateRange } from '../scripts/backfillPlanner';

/**
/**
 * Resume support: a (productId, panel, snapshot_date, period_days) tuple is
 * "done" if the corresponding panel_* table already has a row at that exact
 * (snapshot_date, period_days). period_days is essential — a monthly
 * snapshot whose month-end falls on a Sunday (e.g., 2025-08-31, 2025-11-30)
 * shares snapshot_date with the weekly snapshot for that same Sunday.
 * Without the period_days filter the resume check matched the weekly row
 * and silently skipped the monthly scrape (observed 2026-05-09 on DF
 * 2025-11). Use raw SQL with both keys to avoid that ambiguity.
 *
 * Funnel: rows are keyed also by attribution. We require every requested
 * attribution to have a row at this (snapshot_date, period_days) before
 * skipping — otherwise a partial run leaves one attribution missing
 * forever.
 */
function panelHasData(
  panel: PanelName,
  productId: string,
  snapshotDate: string,
  periodDays: number,
  requiredAttributions?: FunnelAttribution[],
): boolean {
  const db = getDb();
  if (panel === 'funnel') {
    const attrs = requiredAttributions && requiredAttributions.length
      ? requiredAttributions
      : ['last-touch surface' as FunnelAttribution, 'event surface' as FunnelAttribution];
    return attrs.every(attr => {
      const row = db.prepare(
        'SELECT 1 FROM panel_funnel WHERE product_id = ? AND snapshot_date = ? AND period_days = ? AND attribution = ? LIMIT 1'
      ).get(productId, snapshotDate, periodDays, attr);
      return Boolean(row);
    });
  }
  const tableMap: Record<PanelName, string | null> = {
    overview: 'panel_overview',
    funnel: 'panel_funnel',
    revenue: 'panel_revenue',
    addon_content: 'panel_addon_content',
    engagement: 'panel_engagement',
  };
  const table = tableMap[panel];
  if (!table) return false;
  const row = db.prepare(
    `SELECT 1 FROM ${table} WHERE product_id = ? AND snapshot_date = ? AND period_days = ? LIMIT 1`
  ).get(productId, snapshotDate, periodDays);
  return Boolean(row);
}

export interface WorkerRunOptions {
  /** Specific panels to scrape (default: all registered) */
  panels?: PanelName[];
  /** Specific product IDs to scrape (default: all products) */
  productIds?: string[];
  /** Manual analytics date range. Defaults to previous complete natural week. */
  dateRange?: AnalyticsDateRangeInput;
  /** Product-specific historical ranges. When present, worker runs product → panel → weeks. */
  productDateRanges?: { productId: string; dateRanges: ProductDateRange[] }[];
  /** Funnel attribution scopes to collect. */
  funnelAttributions?: FunnelAttribution[];
  /** Skip auth check (used by backfill after pre-validating session). */
  skipAuthCheck?: boolean;
  /**
   * Re-scrape panel-weeks even when a row already exists. Default false:
   * `runForProductDateRanges` skips (panel, snapshot_date) tuples that are
   * already persisted so an interrupted backfill resumes cleanly. Set true
   * when intentionally rebuilding the display layer from a fresh scrape.
   */
  forceRecollect?: boolean;
  /**
   * Skip the inter-task `humanPause` calls (between products, between
   * panels, between weeks). Full-backfill mode opts in: a real human
   * switching weeks within one open panel doesn't pause 4–8 seconds, and
   * the per-input click cadence inside setAnalyticsDateRange already
   * paces the underlying mouse events to physical-human speed. Cooldown
   * after a 429 is a separate path and is unaffected.
   */
  skipInterTaskHumanPause?: boolean;
  /**
   * When true, runForProductDateRanges iterates the supplied dateRanges in
   * the order given (no internal sort). Default false preserves the
   * existing sort-by-startDate behavior for Hermes / scheduler callers.
   * Used by full-backfill to interleave weeks of a month + that month
   * before moving on to the next month.
   */
  preserveOrder?: boolean;
}

let activeRun: { startedAt: string; productIds?: string[]; dateRange?: AnalyticsDateRangeInput } | null = null;

export function getScrapingWorkerStatus(): { running: boolean; startedAt?: string; productIds?: string[]; dateRange?: AnalyticsDateRangeInput } {
  return activeRun ? { running: true, ...activeRun } : { running: false };
}

export const ScrapingWorker = {
  /**
   * Run a scraping job for one or more products.
   */
  async run(options: WorkerRunOptions = {}): Promise<ProductScrapeResult[]> {
    if (activeRun) {
      throw new Error(`ScrapingWorker already running since ${activeRun.startedAt}`);
    }
    activeRun = {
      startedAt: new Date().toISOString(),
      productIds: options.productIds,
      dateRange: options.dateRange,
    };

    try {
    const { panels, productIds } = options;
    const registeredPanels = getRegisteredPanels();
    const targetPanels = panels?.length ? panels.filter(p => registeredPanels.includes(p)) : registeredPanels;

    if (targetPanels.length === 0) {
      logger.warn('ScrapingWorker: no panels to scrape (none registered or none matched filter)');
      return [];
    }

    // Step 0: Refuse to scrape during a global cooldown — a previous run already
    // tripped Meta's rate limit and we owe the platform a break. Also check
    // protected-recovery state: if we triggered ≥2 cooldowns in the last 6h,
    // Meta's platform-side counter is still hot even though our local cooldown
    // expired. Today's incident showed kill-restart cycles charging straight
    // into Meta after each 30m cooldown lapsed, escalating us into a hard 429.
    assertNotCoolingDown();
    assertNotInProtectedRecovery();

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

    // Step 3: Get products to scrape
    const products: Product[] = productIds?.length
      ? productIds.map(id => ProductModel.findById(id)).filter((product): product is Product => Boolean(product))
      : ProductModel.findAll();

    if (products.length === 0) {
      logger.warn('ScrapingWorker: no products found to scrape');
      return [];
    }

    logger.info(`ScrapingWorker starting: ${products.length} products × ${targetPanels.length} panels`);

    // Step 4: Run scrapers per product inside an isolated context that is
    // guaranteed to be closed even if a scraper throws (e.g. RateLimitError).
    // Panel order: overview (most stable, foundational) → engagement (usually
    // present) → revenue → funnel (fragile: attribution × surface) → addon
    // (most likely to be empty for products without IAP). Put fragile panels
    // last so their failures don't block earlier panels from completing.
    const PANEL_PRIORITY: Record<string, number> = {
      overview: 0, engagement: 1, revenue: 2, funnel: 3, addon_content: 4,
    };
    const scrapers = getAllScrapers()
      .filter(s => targetPanels.includes(s.name))
      .sort((a, b) => (PANEL_PRIORITY[a.name] ?? 99) - (PANEL_PRIORITY[b.name] ?? 99));

    return withScrapeSession(cookies as any, async (context) => {
      const page = await context.newPage();
      const results: ProductScrapeResult[] = [];
      try {
        for (let i = 0; i < products.length; i += 1) {
          const product = products[i];
          // A human switching products would close one product's analytics view,
          // navigate, and let the next page settle. Skip the wait before the
          // first product (the run itself is already a fresh user action).
          if (i > 0) {
            try {
              assertNotCoolingDown();
            } catch (err) {
              if (err instanceof RateLimitError) {
                logger.warn(`ScrapingWorker: cooldown active after ${products[i - 1].name ?? products[i - 1].id}; halting remaining ${products.length - i} products`);
                break;
              }
              throw err;
            }
            if (!options.skipInterTaskHumanPause) {
              await humanPause('product', `→ ${product.name ?? product.id}`);
            }
          }
          const rangesForProduct = options.productDateRanges?.find(p => p.productId === product.id)?.dateRanges;
          const runResult = rangesForProduct?.length
            ? await this.runForProductDateRanges(page, product, scrapers, rangesForProduct, options)
            : await this.runForProduct(page, product, scrapers, options);
          results.push(runResult);
        }
      } finally {
        await page.close().catch(() => undefined);
      }
      logger.info(`ScrapingWorker complete: ${results.length} products processed`);
      return results;
    });
    } finally {
      activeRun = null;
    }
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
    // Cooldown may have engaged after the previous product wrapped up — bail
    // before opening a new collection run so we don't waste a panel-0 request.
    assertNotCoolingDown();

    const productId = product.id;
    const runStart = Date.now();
    const run = CollectionRunModel.create({
      product_id: productId,
      panels: scrapers.map(s => s.name),
    });

    logger.info(`[${productId}] Collection run ${run.id} started (${scrapers.length} panels)`);

    // Filter out panels that don't apply to this product type — see productPanelMatrix.ts.
    // Also skip panels flagged in product.scraper_flags (per-product behavioral overrides).
    const applicableScrapers = scrapers.filter(s => {
      if (!isPanelAllowed(product.product_type, s.name)) {
        logger.info(`[${productId}] Skipping ${s.name} panel (not allowed for product_type=${product.product_type})`);
        return false;
      }
      if (s.name === 'addon_content' && product.scraper_flags?.skip_addon_content) {
        logger.info(`[${productId}] Skipping addon_content panel (scraper_flags.skip_addon_content=true)`);
        return false;
      }
      return true;
    });

    const panelResults: PanelScrapeResult[] = [];

    for (let i = 0; i < applicableScrapers.length; i += 1) {
      const scraper = applicableScrapers[i];

      // Pace between panels — a human reads a chart, scrolls, then clicks the
      // next nav link. Skip before the first panel; that wait already happened
      // upstream (between products, or at the start of the run itself).
      if (i > 0) {
        try {
          assertNotCoolingDown();
        } catch (err) {
          // Cooldown engaged mid-run: stop scraping this product cleanly,
          // record the remaining panels as failed.
          logger.warn(`[${productId}] Cooldown engaged; halting remaining panels`);
          panelResults.push({
            panel: scraper.name,
            success: false,
            error: err instanceof Error ? err.message : String(err),
            duration_ms: 0,
          });
          break;
        }
        if (!options.skipInterTaskHumanPause) {
          await humanPause('panel', `${productId} → ${scraper.name}`);
        }
      }

      const panelStart = Date.now();
      try {
        logger.info(`[${productId}] Scraping panel: ${scraper.name}`);
        const results = scraper.name === 'funnel'
          ? await this.scrapeFunnelAttributions(page, product, scraper, options)
          : [await scraper.scrape(page, product, { dateRange: options.dateRange })];

        // Persist before pushing into panelResults so we can downgrade
        // result.success when persistPanelData refuses (empty CSVs / DB write
        // failure / unknown panel). Without this the API response says
        // "panelsOk:N/N success" even when nothing landed in DB.
        for (const result of results) {
          if (!result.success || !result.data) continue;
          const persisted = persistPanelData(result, run.id);
          if (!persisted.success) {
            logger.warn(`[${productId}] Persist refused for ${scraper.name}`, { err: persisted.error });
            result.success = false;
            result.error = persisted.error || 'persist refused';
          }
        }
        panelResults.push(...results);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isPageUnavail = err instanceof PageUnavailableError;
        if (isPageUnavail) {
          logger.warn(`[${productId}] Panel ${scraper.name} fast-failed: ${msg}`);
        } else {
          logger.error(`[${productId}] Panel ${scraper.name} failed`, { msg });
          await pauseOnErrorIfEnabled({
            reason: 'panel scrape failed',
            productId,
            productName: product.name,
            panel: scraper.name,
            startDate: options.dateRange?.startDate,
            endDate: options.dateRange?.endDate,
            errorMessage: msg,
            pageUrl: page.url(),
          });
        }
        panelResults.push({
          panel: scraper.name,
          success: false,
          error: msg,
          duration_ms: Date.now() - panelStart,
        });

        // Hitting Meta's rate limit is a global signal — stop this product and
        // engage the cooldown so the scheduler/triggers also back off.
        if (err instanceof RateLimitError) {
          setCooldown(undefined, `panel ${scraper.name} for ${productId}`);
          break;
        }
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

  async runForProductDateRanges(
    page: import('playwright').Page,
    product: Product,
    scrapers: import('./types').PanelScraper[],
    dateRanges: ProductDateRange[],
    options: WorkerRunOptions = {},
  ): Promise<ProductScrapeResult> {
    assertNotCoolingDown();

    const productId = product.id;
    const runStart = Date.now();
    const run = CollectionRunModel.create({
      product_id: productId,
      panels: scrapers.map(s => s.name),
    });

    logger.info(`[${productId}] Product-first backfill run ${run.id} started (${scrapers.length} panels × ${dateRanges.length} weeks)`);
    updateProgress({
      stage: 'starting',
      run_id: run.id,
      product_id: productId,
      product_name: product.name,
      message: `${scrapers.length} panels × ${dateRanges.length} weeks`,
    });

    const applicableScrapers = scrapers.filter(s => {
      if (!isPanelAllowed(product.product_type, s.name)) {
        logger.info(`[${productId}] Skipping ${s.name} panel (not allowed for product_type=${product.product_type})`);
        return false;
      }
      if (s.name === 'addon_content' && product.scraper_flags?.skip_addon_content) {
        logger.info(`[${productId}] Skipping addon_content panel (scraper_flags.skip_addon_content=true)`);
        return false;
      }
      return true;
    });

    const orderedRanges = options.preserveOrder
      ? [...dateRanges]
      : [...dateRanges].sort((a, b) => a.startDate.localeCompare(b.startDate));
    // panelHasData uses endDate as snapshot_date for the resume check. For
    // weekly ranges (Mon–Sun) the endDate is a Sunday; for monthly ranges
    // (1st–last) the endDate is the month-end (any day of week). Both work
    // with the existing models because findByDate is keyed on (product_id,
    // snapshot_date) without requiring a particular day-of-week. We just
    // require some sane shape: a non-empty range with valid ISO dates.
    for (const r of orderedRanges) {
      const start = new Date(`${r.startDate}T00:00:00`);
      const end = new Date(`${r.endDate}T00:00:00`);
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
        throw new Error(`runForProductDateRanges: invalid range ${r.startDate}..${r.endDate}`);
      }
    }
    const panelResults: PanelScrapeResult[] = [];
    const failurePoints: import('./types').FailurePoint[] = [];
    const panelStatus: Record<string, import('./types').PanelStatus> = {};
    /**
     * Escalation threshold: this many consecutive unit failures within a
     * single (panel, attribution) → skip remaining units in that attribution.
     * If all attributions of a panel reach this state → skip whole panel.
     * Empirically: 3 catches "product has no data here" patterns quickly
     * while still allowing recovery from a single transient flake.
     */
    const MAX_CONSEC_FAIL_PER_ATTRIB = 3;

    // Auth re-validation: a long product batch (5 panels × 6 weeks ≈ 30 scrape
    // units) can outlast cookie freshness. The Hermes path enters via
    // `/api/scrape/run` which only validates auth once at the top of `run()`,
    // so a session that goes stale mid-batch will silently fail every
    // remaining panel-week. Use a DB-only check here — `AuthService.getStatus`
    // would spin up a separate Playwright context inside this still-running
    // scrape's browser session, which is heavy and a context-collision risk.
    // The DB row's `expires_at` + `logged_in` flag are kept fresh by every
    // earlier scrape that exercised the cookies; if those cross into expiry
    // territory mid-run, halt cleanly so the tick's DB-reconcile leaves the
    // unfinished weeks at the queue head.
    const AUTH_REVALIDATE_INTERVAL_MS = 30 * 60_000;
    let lastAuthCheckAt = runStart;
    let authFailureMsg: string | null = null;

    for (let panelIdx = 0; panelIdx < applicableScrapers.length; panelIdx += 1) {
      if (authFailureMsg) break;
      const scraper = applicableScrapers[panelIdx];

      updateProgress({
        stage: 'scraping',
        panel: scraper.name,
        panel_progress: `${panelIdx + 1}/${applicableScrapers.length}`,
      });

      if (panelIdx > 0) {
        try {
          assertNotCoolingDown();
        } catch (err) {
          logger.warn(`[${productId}] Cooldown engaged before panel switch; halting remaining panels`);
          panelResults.push({
            panel: scraper.name,
            success: false,
            error: err instanceof Error ? err.message : String(err),
            duration_ms: 0,
          });
          break;
        }
        if (!options.skipInterTaskHumanPause) {
          await humanPause('panel', `${productId} → ${scraper.name}`);
        }
      }

      // Per-panel escalation state. Reset for each new panel — escalation
      // skipping is bounded to one panel.
      const consecFailByAttrib = new Map<string, number>();
      const skippedAttribs = new Set<string>();
      let panelSkipped = false;
      let panelSuccessCount = 0;
      let panelFailCount = 0;

      // Bracket-then-Probe state (2026-05-14). Before the main sweep, probe
      // each attribution's NEWEST unit to detect a "live tail". If the newest
      // is alive, a 3-consec-fail mid-sweep is treated as a dead-middle gap
      // rather than a dead panel — we suppress escalate-skip and keep sweeping
      // so a later live island (e.g., HNF overview 2026-04-27 onward) isn't
      // missed. If the newest is dead, the original escalate-skip behavior
      // stays (e.g., HN paid engagement 2025-02-16 onward is correctly skipped).
      const PROBE_BUDGET_PER_PANEL = 8;
      let probeBudget = PROBE_BUDGET_PER_PANEL;
      const scrapedIdx = new Set<number>();
      const liveAtNewestByAttrib = new Map<string, boolean>();

      // Build per-panel scrape unit list.
      // Non-funnel: one unit per date range.
      // Funnel:     attribution-outer × date-inner. Switching funnel
      //             attribution is page-state-level work (graphql refire,
      //             chart re-render), so we treat it like a page change:
      //             fix attribution, sweep all dates, then change attribution
      //             once. This avoids the 2N attribution toggles per panel
      //             that the previous order produced — those toggles were
      //             the suspected cause of intermittent "0 CSVs" failures.
      type ScrapeUnit = { dateRange: ProductDateRange; periodDays: number; funnelAttribution?: FunnelAttribution };
      const computePeriodDays = (r: ProductDateRange): number => {
        const start = new Date(`${r.startDate}T00:00:00`);
        const end = new Date(`${r.endDate}T00:00:00`);
        return Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60_000)) + 1;
      };
      const buildUnits = (): ScrapeUnit[] => {
        if (scraper.name !== 'funnel') {
          return orderedRanges.map(r => ({ dateRange: r, periodDays: computePeriodDays(r) }));
        }
        const attribs: FunnelAttribution[] = options.funnelAttributions?.length
          ? options.funnelAttributions
          : ['event surface', 'last-touch surface'];
        const out: ScrapeUnit[] = [];
        for (const attribution of attribs) {
          for (const r of orderedRanges) {
            const periodDays = computePeriodDays(r);
            // last-touch global floor — see analyticsCsvClient LAST_TOUCH_DATA_AVAILABLE_FROM.
            if (attribution === 'last-touch surface' && r.endDate < '2025-12-01') continue;
            // Monthly path inside analyticsCsvClient deliberately skips
            // last-touch and returns 0 CSVs; surface that policy here so
            // we don't emit a useless scrape unit per month.
            if (attribution === 'last-touch surface' && periodDays >= 28) continue;
            out.push({ dateRange: r, periodDays, funnelAttribution: attribution });
          }
        }
        return out;
      };
      const units: ScrapeUnit[] = buildUnits();
      // All distinct attribution keys in this panel (for non-funnel this is
      // just ['_']). Used to know when ALL attributions have been skipped →
      // panel-level skip.
      const allAttribKeys = new Set(units.map(u => u.funnelAttribution ?? '_'));

      // ── scrapeUnitNow: extracted scrape-one-unit logic ────────────────
      // Returns true on success (including resume cache hits), false on
      // graceful fail. Throws RateLimitError to let the caller halt the panel
      // and engage cooldown. Updates panelResults / failurePoints / success+
      // fail counters / recordSuccess|Error. Marks scrapedIdx so the same
      // unit is not redone by the main sweep after a pre-sweep probe.
      // Does NOT touch consecFailByAttrib or escalation state — that's the
      // caller's responsibility (different per source).
      const scrapeUnitNow = async (unitIdx: number, source: 'sweep' | 'probe'): Promise<boolean> => {
        scrapedIdx.add(unitIdx);
        const unit = units[unitIdx];
        const { dateRange, periodDays: expectedPeriodDays, funnelAttribution } = unit;
        const unitLabel = funnelAttribution
          ? `${dateRange.startDate}..${dateRange.endDate} (${funnelAttribution})`
          : `${dateRange.startDate}..${dateRange.endDate}`;
        const sourceTag = source === 'probe' ? ' [probe]' : '';

        updateProgress({
          week: { startDate: dateRange.startDate, endDate: dateRange.endDate },
          week_progress: `${unitIdx + 1}/${units.length}`,
        });

        // Resume: skip if already in DB. Counts as success since the data
        // is present (which is what live-frontier probe is verifying).
        const resumeAttribs = funnelAttribution ? [funnelAttribution] : undefined;
        if (!options.forceRecollect && panelHasData(scraper.name, productId, dateRange.endDate, expectedPeriodDays, resumeAttribs)) {
          logger.info(`[${productId}] Skipping ${scraper.name} ${unitLabel}${sourceTag} — already persisted (resume)`);
          panelResults.push({ panel: scraper.name, success: true, duration_ms: 0 });
          panelSuccessCount += 1;
          return true;
        }

        // Auth re-validation gate (sweep only — probes are 1 shot, no need)
        if (source === 'sweep' && Date.now() - lastAuthCheckAt >= AUTH_REVALIDATE_INTERVAL_MS) {
          lastAuthCheckAt = Date.now();
          const session = AuthSessionModel.getLatest();
          const expired = session?.expires_at
            ? new Date(session.expires_at).getTime() <= Date.now()
            : false;
          if (!session || session.logged_in !== 1 || expired) {
            authFailureMsg = expired
              ? `auth re-validation: session expires_at=${session?.expires_at} has passed`
              : `auth re-validation: session not logged_in (db row missing or logged_in=${session?.logged_in})`;
            logger.error(`[${productId}] ${authFailureMsg} — halting product batch`);
            panelResults.push({ panel: scraper.name, success: false, error: authFailureMsg, duration_ms: 0 });
            throw new Error(authFailureMsg);
          }
          logger.info(`[${productId}] Auth re-validated mid-run via DB cache (loggedIn=true, expires_at=${session.expires_at ?? 'n/a'})`);
        }

        // Cooldown + humanPause (skip for very first unit of the panel run)
        if (scrapedIdx.size > 1) {
          try {
            assertNotCoolingDown();
          } catch (err) {
            logger.warn(`[${productId}] Cooldown engaged before unit switch; halting ${scraper.name}`);
            panelResults.push({ panel: scraper.name, success: false, error: err instanceof Error ? err.message : String(err), duration_ms: 0 });
            throw err;
          }
          if (!options.skipInterTaskHumanPause) {
            await humanPause('week', `${productId} → ${scraper.name} → ${unitLabel}${sourceTag}`);
          }
        }

        const unitStart = Date.now();
        try {
          logger.info(`[${productId}] Scraping panel/week: ${scraper.name} ${unitLabel}${sourceTag}`);
          const scrapeOptions: { dateRange: ProductDateRange; funnelAttribution?: FunnelAttribution } = { dateRange };
          if (funnelAttribution) scrapeOptions.funnelAttribution = funnelAttribution;
          const result = await scraper.scrape(page, product, scrapeOptions);

          if (result.success && result.data) {
            const persisted = persistPanelData(result, run.id);
            if (!persisted.success) {
              logger.warn(`[${productId}] Persist refused for ${scraper.name} ${dateRange.endDate}${funnelAttribution ? ` (${funnelAttribution})` : ''}`, { err: persisted.error });
              result.success = false;
              result.error = persisted.error || 'persist refused';
            }
          }
          const unitDuration = Date.now() - unitStart;
          logger.info(`[${productId}] Completed panel/week: ${scraper.name} ${unitLabel}${sourceTag} in ${unitDuration}ms (success=${result.success})`);
          panelResults.push(result);

          if (result.success) {
            recordSuccess(scraper.name, dateRange.endDate);
            panelSuccessCount += 1;
            return true;
          }
          failurePoints.push({
            panel: scraper.name,
            attribution: funnelAttribution,
            date: dateRange.endDate,
            reason: 'persist_refused',
            detail: result.error?.slice(0, 200),
          });
          panelFailCount += 1;
          return false;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isPageUnavail = err instanceof PageUnavailableError;
          if (isPageUnavail) {
            logger.warn(`[${productId}] Panel ${scraper.name} fast-failed for ${unitLabel}${sourceTag}: ${msg}`);
          } else {
            logger.error(`[${productId}] Panel ${scraper.name} failed for ${unitLabel}${sourceTag}`, { msg });
            if (source === 'sweep') {
              await pauseOnErrorIfEnabled({
                reason: 'panel/week scrape failed',
                productId,
                productName: product.name,
                panel: scraper.name,
                attribution: funnelAttribution,
                startDate: dateRange.startDate,
                endDate: dateRange.endDate,
                periodDays: expectedPeriodDays,
                errorMessage: msg,
                pageUrl: page.url(),
              });
            }
          }
          panelResults.push({ panel: scraper.name, success: false, error: msg, duration_ms: Date.now() - unitStart });
          recordError(scraper.name, dateRange.endDate, msg);
          failurePoints.push({
            panel: scraper.name,
            attribution: funnelAttribution,
            date: dateRange.endDate,
            reason: isPageUnavail ? 'page_unavailable' : (err instanceof RateLimitError ? 'rate_limited' : 'exception'),
            detail: msg.slice(0, 200),
          });
          panelFailCount += 1;
          if (err instanceof RateLimitError) {
            setCooldown(undefined, `panel ${scraper.name} for ${productId}`);
            throw err;
          }
          return false;
        }
      };

      // ── Pre-sweep: probe newest unit per attribution ──────────────────
      // 1 probe per attribKey. Records liveAtNewestByAttrib[key] = true|false.
      // The main sweep below uses this to decide whether to escalate on
      // 3-consec-fail or keep sweeping through a dead mid-segment.
      let preSweepHalted = false;
      for (const attribKey of allAttribKeys) {
        if (probeBudget <= 0) break;
        let newestIdx = -1;
        for (let i = units.length - 1; i >= 0; i -= 1) {
          if ((units[i].funnelAttribution ?? '_') === attribKey) { newestIdx = i; break; }
        }
        if (newestIdx < 0) continue;
        try {
          const ok = await scrapeUnitNow(newestIdx, 'probe');
          probeBudget -= 1;
          liveAtNewestByAttrib.set(attribKey, ok);
          logger.info(`[${productId}] [bracket-probe] ${scraper.name}${attribKey === '_' ? '' : ` (${attribKey})`} newest=${ok ? 'ALIVE' : 'dead'} — ${ok ? 'will SUPPRESS escalate on mid-sweep dead clusters' : 'keep default escalate-skip behavior'}`);
        } catch (err) {
          if (err instanceof RateLimitError) {
            preSweepHalted = true;
            break;
          }
          // Auth or other fatal — bubble up to break panel loop.
          throw err;
        }
      }
      if (preSweepHalted) break;

      // ── Main sweep ────────────────────────────────────────────────────
      for (let unitIdx = 0; unitIdx < units.length; unitIdx += 1) {
        if (scrapedIdx.has(unitIdx)) continue; // pre-sweep handled this one

        const unit = units[unitIdx];
        const { dateRange, funnelAttribution } = unit;
        const attribKey = funnelAttribution ?? '_';

        // Escalation short-circuit
        if (panelSkipped) {
          panelResults.push({ panel: scraper.name, success: false, error: 'skipped: panel escalation', duration_ms: 0 });
          failurePoints.push({ panel: scraper.name, attribution: funnelAttribution, date: dateRange.endDate, reason: 'escalation_skip', detail: 'panel marked skipped after consecutive failures' });
          panelFailCount += 1;
          continue;
        }
        if (skippedAttribs.has(attribKey)) {
          panelResults.push({ panel: scraper.name, success: false, error: 'skipped: attribution escalation', duration_ms: 0 });
          failurePoints.push({ panel: scraper.name, attribution: funnelAttribution, date: dateRange.endDate, reason: 'escalation_skip', detail: 'attribution marked skipped after consecutive failures' });
          panelFailCount += 1;
          continue;
        }

        let success: boolean;
        try {
          success = await scrapeUnitNow(unitIdx, 'sweep');
        } catch (err) {
          if (err instanceof RateLimitError) break;
          // auth / other fatal — bubble up to break the panel loop
          throw err;
        }

        // Consec-fail accounting + escalation decision (with bracket-probe override)
        if (success) {
          consecFailByAttrib.set(attribKey, 0);
        } else {
          const consec = (consecFailByAttrib.get(attribKey) ?? 0) + 1;
          consecFailByAttrib.set(attribKey, consec);
          if (consec >= MAX_CONSEC_FAIL_PER_ATTRIB) {
            if (liveAtNewestByAttrib.get(attribKey) === true) {
              // Newest is alive → this is a dead MID-segment, not a dead panel.
              // Reset counter and continue linear sweep until we hit live data
              // again. (Future: replace with bisection to avoid sweeping the
              // dead segment one-by-one.)
              consecFailByAttrib.set(attribKey, 0);
              logger.warn(`[${productId}] [bracket-probe] ${scraper.name}${attribKey === '_' ? '' : ` (${attribKey})`} hit ${consec} consec fails — SUPPRESSING escalate (newest is alive, continuing sweep through dead segment)`);
            } else {
              skippedAttribs.add(attribKey);
              logger.warn(`[${productId}] Escalation: ${scraper.name}${funnelAttribution ? ` (${funnelAttribution})` : ''} hit ${consec} consec fails — skipping remaining dates in this attribution`);
              if (skippedAttribs.size >= allAttribKeys.size) {
                panelSkipped = true;
                logger.warn(`[${productId}] Escalation: ${scraper.name} all attributions skipped — skipping remaining units of this panel`);
              }
            }
          }
        }
      }

      // Tally per-panel status. 'completed' = all units OK; 'partial' = mix;
      // 'skipped_after_failures' = escalation kicked in; 'skipped_all_failed'
      // = no unit succeeded (e.g. product has no data for this panel).
      if (panelSuccessCount > 0 && panelFailCount === 0) {
        panelStatus[scraper.name] = 'completed';
      } else if (panelSuccessCount > 0 && panelFailCount > 0) {
        panelStatus[scraper.name] = panelSkipped ? 'skipped_after_failures' : 'partial';
      } else if (panelSkipped) {
        panelStatus[scraper.name] = 'skipped_after_failures';
      } else {
        panelStatus[scraper.name] = 'skipped_all_failed';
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
      `[${productId}] Product-first backfill run ${run.id} ${status}: ${successCount}/${panelResults.length} panel-week results in ${totalDuration}ms`,
    );
    resetProgress(authFailureMsg ? 'aborted' : status === 'failed' ? 'aborted' : 'completed');

    return {
      productId,
      runId: run.id,
      status,
      panels: panelResults,
      totalDuration_ms: totalDuration,
      panelStatus,
      failurePoints,
    };
  },

  async scrapeFunnelAttributions(
    page: import('playwright').Page,
    product: Product,
    scraper: import('./types').PanelScraper,
    options: WorkerRunOptions,
  ): Promise<PanelScrapeResult[]> {
    const requested: FunnelAttribution[] = options.funnelAttributions?.length
      ? options.funnelAttributions
      : ['last-touch surface', 'event surface'];

    const range = getAnalyticsDateRange(options.dateRange);
    const { snapshotDate } = range;
    const isMonthly = range.periodDays >= 28;
    const attributions = requested.filter(attr => {
      // Monthly: last-touch attribution is deferred per operator policy until
      // Meta backfills monthly last-touch (memory `feedback_monthly_no_csv`).
      // Skip at the orchestrator level so the partial count is honest — the
      // collector also early-returns empty on this combination. Synced from
      // src/weekly/orchestrator.ts on 2026-05-21.
      if (isMonthly && attr === 'last-touch surface') {
        logger.info('Skipping last-touch funnel scrape — monthly policy', {
          productId: product.id,
          snapshotDate,
        });
        return false;
      }
      if (attr === 'last-touch surface' && snapshotDate < LAST_TOUCH_DATA_AVAILABLE_FROM) {
        logger.info('Skipping last-touch funnel scrape — pre-cutoff week', {
          productId: product.id,
          snapshotDate,
          cutoff: LAST_TOUCH_DATA_AVAILABLE_FROM,
        });
        return false;
      }
      return true;
    });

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
