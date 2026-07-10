import { closeDb, getDb } from '@config/database';
import { logger } from '@config/logger';
import { CookieManager } from '@meta/cookieManager';
import { closeBrowser, getBrowserContext } from '@meta/browser';
import { bypassCurrentCooldownForProcess } from '@meta/pacing';
import { AuthService } from '@services/authService';
import { ProductModel } from '@models/productModel';
import { persistPanelData } from '@workers/persister';
import { EngagementScraper } from '@workers/panels/engagementScraper';
import { RevenueScraper } from '@workers/panels/revenueScraper';
import { AddonContentScraper } from '@workers/panels/addonContentScraper';
import { FunnelScraper } from '@workers/panels/funnelScraper';
import type { Product } from '../types/panels';
import type { PanelScraper } from '@workers/types';
import type { FunnelAttribution } from '@scraper/analyticsCsvClient';

type BatchPanel = 'engagement' | 'revenue' | 'addon_content' | 'funnel';

interface JobRange {
  label: 'latest-week' | 'june-month';
  start: string;
  end: string;
  period: 'week' | 'month';
}

interface Job {
  product: Product;
  range: JobRange;
  panel: BatchPanel;
  attribution?: FunnelAttribution;
}

interface Args {
  products: string[];
  onlyMissing: boolean;
  panels: BatchPanel[];
  ranges: JobRange[];
  ignoreLocalCooldown: boolean;
}

const SCRAPERS: Record<BatchPanel, PanelScraper> = {
  engagement: EngagementScraper,
  revenue: RevenueScraper,
  addon_content: AddonContentScraper,
  funnel: FunnelScraper,
};

const RANGES: Record<JobRange['label'], JobRange> = {
  'latest-week': { label: 'latest-week', start: '2026-06-29', end: '2026-07-05', period: 'week' },
  'june-month': { label: 'june-month', start: '2026-06-01', end: '2026-06-30', period: 'month' },
};

function usage(): never {
  throw new Error(
    'Usage: npx ts-node -r tsconfig-paths/register src/scripts/batch-direct-backfill.ts ' +
    '[--products all|id,id] [--ranges latest-week,june-month] [--panels engagement,revenue,addon_content,funnel] ' +
    '[--include-existing] [--ignore-local-cooldown]',
  );
}

function parseList(value: string | undefined): string[] {
  return value ? value.split(',').map(x => x.trim()).filter(Boolean) : [];
}

function parseArgs(argv: string[]): Args {
  const out: Args = {
    products: ['all'],
    onlyMissing: true,
    panels: ['engagement', 'revenue', 'addon_content', 'funnel'],
    ranges: [RANGES['latest-week'], RANGES['june-month']],
    ignoreLocalCooldown: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--products' && value) {
      out.products = parseList(value);
      i += 1;
    } else if (key === '--ranges' && value) {
      const labels = parseList(value) as JobRange['label'][];
      if (labels.some(label => !RANGES[label])) usage();
      out.ranges = labels.map(label => RANGES[label]);
      i += 1;
    } else if (key === '--panels' && value) {
      const panels = parseList(value) as BatchPanel[];
      if (panels.some(panel => !SCRAPERS[panel])) usage();
      out.panels = panels;
      i += 1;
    } else if (key === '--include-existing') {
      out.onlyMissing = false;
    } else if (key === '--ignore-local-cooldown') {
      out.ignoreLocalCooldown = true;
    } else {
      usage();
    }
  }
  return out;
}

function shadowExists(job: Job): boolean {
  const row = getDb().prepare(`
    SELECT 1
    FROM shadow_timeseries
    WHERE product_id = ?
      AND panel = ?
      AND period = ?
      AND date = ?
      AND COALESCE(attribution, '') = ?
    LIMIT 1
  `).get(
    job.product.id,
    job.panel,
    job.range.period,
    job.range.end,
    job.attribution ?? '',
  );
  return !!row;
}

function makeJobs(args: Args): Job[] {
  const allProducts = ProductModel.findAll();
  const selected = args.products.includes('all')
    ? allProducts
    : allProducts.filter(product => args.products.includes(product.id));

  const jobs: Job[] = [];
  for (const product of selected) {
    const isNoRevenueFreeProduct = /\bfree\b/i.test(product.name) || product.product_type === 'free_referral';
    for (const range of args.ranges) {
      for (const panel of args.panels) {
        if (panel === 'addon_content' && product.scraper_flags?.skip_addon_content) continue;
        if (panel === 'revenue' && isNoRevenueFreeProduct) continue;
        jobs.push({
          product,
          range,
          panel,
          attribution: panel === 'funnel' ? 'event surface' : undefined,
        });
      }
    }
  }
  return args.onlyMissing ? jobs.filter(job => !shadowExists(job)) : jobs;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.ignoreLocalCooldown) bypassCurrentCooldownForProcess();

  const authStatus = await AuthService.getStatus();
  if (!authStatus.loggedIn) throw new Error('Meta auth is not valid; refresh cookies/login first');

  const cookies = CookieManager.load();
  if (!cookies?.length) throw new Error('No Meta cookies available');

  const jobs = makeJobs(args);
  console.log(JSON.stringify({
    planned_jobs: jobs.length,
    jobs: jobs.map(job => ({
      product: job.product.name,
      productId: job.product.id,
      range: job.range.label,
      panel: job.panel,
      attribution: job.attribution ?? '',
    })),
  }, null, 2));

  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  page.setDefaultTimeout(90_000);

  const successes: string[] = [];
  const failures: { job: string; error: string }[] = [];

  try {
    for (const job of jobs) {
      const id = `${job.product.name} ${job.range.label} ${job.panel}${job.attribution ? ` ${job.attribution}` : ''}`;
      const runId = `batch-direct-${job.panel}-${job.range.end}-${Date.now()}`;
      logger.info(`[batch-direct] ${id}`);
      try {
        const result = await SCRAPERS[job.panel].scrape(page, job.product, {
          dateRange: { startDate: job.range.start, endDate: job.range.end },
          funnelAttribution: job.attribution,
        });
        const persisted = persistPanelData(result, runId);
        if (!persisted.success) throw new Error(persisted.error ?? 'persist failed');
        successes.push(id);
        console.log(JSON.stringify({
          ok: true,
          product: job.product.name,
          productId: job.product.id,
          range: job.range.label,
          panel: job.panel,
          attribution: job.attribution ?? '',
          downloads: result.downloads?.length ?? 0,
          duration_ms: result.duration_ms,
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push({ job: id, error: message });
        logger.error(`[batch-direct] failed ${id}: ${message}`);
        console.log(JSON.stringify({ ok: false, job: id, error: message }));
      }
    }
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
    await closeBrowser().catch(() => undefined);
    closeDb();
  }

  console.log(JSON.stringify({ done: true, successes, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(async err => {
    console.error('[batch-direct-backfill] fatal:', err instanceof Error ? err.stack ?? err.message : err);
    await closeBrowser().catch(() => undefined);
    closeDb();
    process.exit(1);
  });
}
