/**
 * Smart weekly gap fill.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/backfill-missing-weeks-smart.ts
 *   npx ts-node -r tsconfig-paths/register src/scripts/backfill-missing-weeks-smart.ts --execute
 *   npx ts-node -r tsconfig-paths/register src/scripts/backfill-missing-weeks-smart.ts --start 2026-06-22 --end 2026-07-05 --execute
 *
 * Policy:
 *   - Non-funnel panels are scraped normally for each missing natural week.
 *   - Funnel last-touch is preferred only when the downloaded CSVs actually
 *     cover the target week and contain non-zero data.
 *   - If last-touch is not ready, scrape event surface now and record a
 *     deferred last-touch unit for a later overwrite/backfill.
 */

import * as fs from 'fs';
import * as path from 'path';
import { closeDb, getDb } from '@config/database';
import { logger } from '@config/logger';
import { ProductModel } from '@models/productModel';
import { CookieManager } from '@meta/cookieManager';
import { getBrowserContext, closeBrowser } from '@meta/browser';
import { getAnalyticsDateRange, parseLocalDate, formatDate, addDays } from '@meta/urls';
import { downloadFunnelCsvs, type FunnelAttribution } from '@scraper/analyticsCsvClient';
import { mapFunnelCsv } from '@workers/panels/csvMappers';
import { ScrapingWorker } from '@workers/scrapingWorker';
import { isPanelAllowed } from '@workers/productPanelMatrix';
import { registerAllScrapers } from '@workers/register';
import type { Product } from '../types/panels';
import type { PanelName } from '../types/panels';

type WeekRange = { startDate: string; endDate: string };
type ProbeStatus = 'last-touch-ready' | 'event-now-last-touch-deferred' | 'already-present' | 'not-applicable' | 'probe-error';

type ProbeRow = {
  productId: string;
  productName?: string;
  week: WeekRange;
  status: ProbeStatus;
  attributionNow?: FunnelAttribution;
  reason: string;
};

const DEFERRED_QUEUE_PATH = path.resolve(process.cwd(), 'data/deferred_last_touch_queue.json');
const NON_FUNNEL_PANELS: PanelName[] = ['overview', 'engagement', 'revenue', 'addon_content'];

function parseArgs(argv: string[]): {
  execute: boolean;
  startDate?: string;
  endDate?: string;
  productIds?: string[];
  probeMode: 'canary' | 'all';
} {
  const productIds: string[] = [];
  let startDate: string | undefined;
  let endDate: string | undefined;
  let execute = false;
  let probeMode: 'canary' | 'all' = 'canary';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--execute') execute = true;
    else if (arg === '--start' && next) { startDate = next; i += 1; }
    else if (arg === '--end' && next) { endDate = next; i += 1; }
    else if (arg === '--product' && next) { productIds.push(next); i += 1; }
    else if (arg === '--probe-mode' && next) {
      if (next !== 'canary' && next !== 'all') throw new Error(`Invalid --probe-mode: ${next}`);
      probeMode = next;
      i += 1;
    }
  }

  return {
    execute,
    startDate,
    endDate,
    productIds: productIds.length ? productIds : undefined,
    probeMode,
  };
}

function latestCompletedSunday(now: Date = new Date()): Date {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dow = today.getDay();
  return addDays(today, -(dow === 0 ? 7 : dow));
}

function nextMondayAfter(date: string): Date {
  const parsed = parseLocalDate(date);
  if (!parsed) throw new Error(`Invalid date: ${date}`);
  return addDays(parsed, 1);
}

function naturalWeeks(startDate?: string, endDate?: string): WeekRange[] {
  let start: Date;
  let end: Date;

  if (startDate && endDate) {
    const parsedStart = parseLocalDate(startDate);
    const parsedEnd = parseLocalDate(endDate);
    if (!parsedStart || !parsedEnd || parsedEnd < parsedStart) {
      throw new Error(`Invalid range: ${startDate}..${endDate}`);
    }
    start = parsedStart;
    end = parsedEnd;
  } else {
    const db = getDb();
    const row = db.prepare(`
      SELECT MIN(latest) AS latest FROM (
        SELECT MAX(snapshot_date) AS latest FROM panel_overview WHERE period_days=7
        UNION ALL SELECT MAX(snapshot_date) FROM panel_revenue WHERE period_days=7
        UNION ALL SELECT MAX(snapshot_date) FROM panel_engagement WHERE period_days=7
        UNION ALL SELECT MAX(snapshot_date) FROM panel_funnel WHERE period_days=7
        UNION ALL SELECT MAX(snapshot_date) FROM panel_addon_content WHERE period_days=7
      )
    `).get() as { latest?: string } | undefined;
    if (!row?.latest) throw new Error('Cannot infer latest weekly snapshot from DB; pass --start and --end.');
    start = nextMondayAfter(row.latest);
    end = latestCompletedSunday();
  }

  const weeks: WeekRange[] = [];
  for (let cursor = new Date(start); cursor <= end; cursor = addDays(cursor, 7)) {
    const sunday = addDays(cursor, 6);
    if (sunday > end) break;
    weeks.push({ startDate: formatDate(cursor), endDate: formatDate(sunday) });
  }
  return weeks;
}

function panelHasFunnel(productId: string, week: WeekRange, attribution: FunnelAttribution): boolean {
  const db = getDb();
  const row = db.prepare(`
    SELECT 1 FROM panel_funnel
    WHERE product_id=? AND snapshot_date=? AND period_days=7 AND attribution=?
    LIMIT 1
  `).get(productId, week.endDate, attribution);
  return Boolean(row);
}

function maxDate(rows: Array<{ date?: string }>): string | undefined {
  return rows
    .map(r => r.date)
    .filter((d): d is string => Boolean(d))
    .sort()
    .at(-1);
}

function sumMetric(rows: Array<Record<string, unknown>>, keys: string[]): number {
  let total = 0;
  for (const row of rows) {
    for (const key of keys) {
      const raw = row[key];
      if (typeof raw === 'number' && Number.isFinite(raw)) total += raw;
    }
  }
  return total;
}

function lastTouchReady(downloads: Awaited<ReturnType<typeof downloadFunnelCsvs>>['downloads'], week: WeekRange): { ready: boolean; reason: string } {
  if (downloads.length === 0) {
    return { ready: false, reason: 'last-touch returned 0 CSVs' };
  }

  const mapped = mapFunnelCsv(downloads, 'last-touch surface') as any;
  const tsFunnel = Array.isArray(mapped.ts_funnel) ? mapped.ts_funnel : [];
  const latestDate = maxDate(tsFunnel);
  const volume = Number(mapped.reach ?? 0) + Number(mapped.clicks ?? 0) + Number(mapped.conversions ?? 0)
    + sumMetric(tsFunnel, ['reach', 'clicks', 'conversions', 'wishlist_adds']);

  if (!latestDate || latestDate < week.endDate) {
    return { ready: false, reason: `last-touch latest date ${latestDate ?? 'n/a'} < ${week.endDate}` };
  }
  if (volume <= 0) {
    return { ready: false, reason: 'last-touch covered the date range but all core metrics are zero' };
  }
  return { ready: true, reason: `last-touch covered through ${latestDate} with non-zero metrics` };
}

async function probeFunnelPlan(products: Product[], weeks: WeekRange[]): Promise<ProbeRow[]> {
  const cookies = CookieManager.load();
  if (!cookies?.length) throw new Error('No Meta cookies found. Run npm run cookies:chrome first.');

  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  const rows: ProbeRow[] = [];

  try {
    for (const week of weeks) {
      for (const product of products) {
        if (!isPanelAllowed(product.product_type, 'funnel')) {
          rows.push({
            productId: product.id,
            productName: product.name,
            week,
            status: 'not-applicable',
            reason: `funnel not allowed for product_type=${product.product_type}`,
          });
          continue;
        }

        if (panelHasFunnel(product.id, week, 'last-touch surface')) {
          rows.push({
            productId: product.id,
            productName: product.name,
            week,
            status: 'already-present',
            attributionNow: 'last-touch surface',
            reason: 'last-touch already present in DB',
          });
          continue;
        }

        try {
          logger.info(`[smart-backfill] probe last-touch ${product.id} ${week.startDate}..${week.endDate}`);
          const result = await downloadFunnelCsvs(page, product, {
            dateRange: week,
            attribution: 'last-touch surface',
          });
          const readiness = lastTouchReady(result.downloads, week);
          rows.push({
            productId: product.id,
            productName: product.name,
            week,
            status: readiness.ready ? 'last-touch-ready' : 'event-now-last-touch-deferred',
            attributionNow: readiness.ready ? 'last-touch surface' : 'event surface',
            reason: readiness.reason,
          });
        } catch (err) {
          rows.push({
            productId: product.id,
            productName: product.name,
            week,
            status: 'probe-error',
            attributionNow: 'event surface',
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
  }

  return rows;
}

async function probeFunnelPlanCanary(products: Product[], weeks: WeekRange[]): Promise<ProbeRow[]> {
  const cookies = CookieManager.load();
  if (!cookies?.length) throw new Error('No Meta cookies found. Run npm run cookies:chrome first.');

  const canary = products.find(p => p.id === '23963943953294730')
    ?? products.find(p => isPanelAllowed(p.product_type, 'funnel'));
  if (!canary) throw new Error('No funnel-capable product available for canary probe');

  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  const rows: ProbeRow[] = [];

  try {
    for (const week of weeks) {
      logger.info(`[smart-backfill] canary probe last-touch ${canary.id} ${week.startDate}..${week.endDate}`);
      let attributionNow: FunnelAttribution = 'event surface';
      let status: ProbeStatus = 'event-now-last-touch-deferred';
      let reason = '';

      try {
        const result = await downloadFunnelCsvs(page, canary, {
          dateRange: week,
          attribution: 'last-touch surface',
        });
        const readiness = lastTouchReady(result.downloads, week);
        attributionNow = readiness.ready ? 'last-touch surface' : 'event surface';
        status = readiness.ready ? 'last-touch-ready' : 'event-now-last-touch-deferred';
        reason = `canary ${canary.name ?? canary.id}: ${readiness.reason}`;
      } catch (err) {
        attributionNow = 'event surface';
        status = 'probe-error';
        reason = `canary ${canary.name ?? canary.id}: ${err instanceof Error ? err.message : String(err)}`;
      }

      for (const product of products) {
        if (!isPanelAllowed(product.product_type, 'funnel')) {
          rows.push({
            productId: product.id,
            productName: product.name,
            week,
            status: 'not-applicable',
            reason: `funnel not allowed for product_type=${product.product_type}`,
          });
          continue;
        }
        if (status === 'last-touch-ready' && panelHasFunnel(product.id, week, 'last-touch surface')) {
          rows.push({
            productId: product.id,
            productName: product.name,
            week,
            status: 'already-present',
            attributionNow: 'last-touch surface',
            reason: 'last-touch already present in DB',
          });
          continue;
        }
        rows.push({
          productId: product.id,
          productName: product.name,
          week,
          status,
          attributionNow,
          reason,
        });
      }
    }
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
  }

  return rows;
}

function appendDeferred(rows: ProbeRow[]): void {
  const deferred = rows
    .filter(r => r.status === 'event-now-last-touch-deferred')
    .map(r => ({
      productId: r.productId,
      productName: r.productName,
      startDate: r.week.startDate,
      endDate: r.week.endDate,
      panel: 'funnel',
      attribution: 'last-touch surface',
      reason: r.reason,
      queuedAt: new Date().toISOString(),
    }));

  if (!deferred.length) return;

  fs.mkdirSync(path.dirname(DEFERRED_QUEUE_PATH), { recursive: true });
  const existing = fs.existsSync(DEFERRED_QUEUE_PATH)
    ? JSON.parse(fs.readFileSync(DEFERRED_QUEUE_PATH, 'utf8')) as unknown[]
    : [];
  const byKey = new Map<string, unknown>();
  for (const item of [...existing, ...deferred] as Array<any>) {
    const key = [item.productId, item.startDate, item.endDate, item.panel, item.attribution].join('|');
    byKey.set(key, item);
  }
  fs.writeFileSync(DEFERRED_QUEUE_PATH, JSON.stringify([...byKey.values()], null, 2), 'utf8');
}

async function executePlan(products: Product[], weeks: WeekRange[], plan: ProbeRow[]): Promise<void> {
  for (const week of weeks) {
    logger.info(`[smart-backfill] non-funnel panels ${week.startDate}..${week.endDate}`);
    await ScrapingWorker.run({
      productIds: products.map(p => p.id),
      panels: NON_FUNNEL_PANELS,
      dateRange: week,
    });

    for (const attribution of ['last-touch surface', 'event surface'] as FunnelAttribution[]) {
      const productIds = plan
        .filter(r => r.week.endDate === week.endDate && r.attributionNow === attribution)
        .map(r => r.productId);
      if (!productIds.length) continue;

      logger.info(`[smart-backfill] funnel ${attribution} ${week.startDate}..${week.endDate} products=${productIds.length}`);
      await ScrapingWorker.run({
        productIds,
        panels: ['funnel'],
        dateRange: week,
        funnelAttributions: [attribution],
      });
    }
  }

  appendDeferred(plan);
}

async function main(): Promise<void> {
  registerAllScrapers();
  const args = parseArgs(process.argv.slice(2));
  const weeks = naturalWeeks(args.startDate, args.endDate);
  if (!weeks.length) {
    logger.info('[smart-backfill] no missing complete natural weeks');
    return;
  }

  const allProducts = ProductModel.findAll();
  const products = args.productIds?.length
    ? allProducts.filter(p => args.productIds!.includes(p.id))
    : allProducts;
  if (!products.length) throw new Error('No matching products');

  logger.info(`[smart-backfill] weeks=${weeks.map(w => `${w.startDate}..${w.endDate}`).join(', ')} products=${products.length} execute=${args.execute} probeMode=${args.probeMode}`);

  const plan = args.probeMode === 'all'
    ? await probeFunnelPlan(products, weeks)
    : await probeFunnelPlanCanary(products, weeks);
  const summary = plan.map(r => ({
    productId: r.productId,
    productName: r.productName,
    week: `${r.week.startDate}..${r.week.endDate}`,
    status: r.status,
    attributionNow: r.attributionNow,
    reason: r.reason,
  }));
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ execute: args.execute, weeks, plan: summary }, null, 2));

  if (args.execute) {
    await executePlan(products, weeks, plan);
  }
}

main()
  .catch(err => {
    // eslint-disable-next-line no-console
    console.error('[smart-backfill] fatal:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeBrowser().catch(() => undefined);
    closeDb();
  });
