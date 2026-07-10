import { closeDb } from '@config/database';
import { logger } from '@config/logger';
import { CookieManager } from '@meta/cookieManager';
import { closeBrowser, getBrowserContext } from '@meta/browser';
import { AuthService } from '@services/authService';
import { ProductModel } from '@models/productModel';
import { persistPanelData } from '@workers/persister';
import { bypassCurrentCooldownForProcess } from '@meta/pacing';
import { EngagementScraper } from '@workers/panels/engagementScraper';
import { RevenueScraper } from '@workers/panels/revenueScraper';
import { AddonContentScraper } from '@workers/panels/addonContentScraper';
import { FunnelScraper } from '@workers/panels/funnelScraper';
import type { PanelName } from '../types/panels';
import type { PanelScraper } from '@workers/types';
import type { FunnelAttribution } from '@scraper/analyticsCsvClient';

type DirectPanel = Extract<PanelName, 'engagement' | 'revenue' | 'addon_content' | 'funnel'>;

interface Args {
  productId: string;
  start: string;
  end: string;
  panel: DirectPanel;
  attribution?: FunnelAttribution;
  ignoreLocalCooldown: boolean;
}

const SCRAPERS: Record<DirectPanel, PanelScraper> = {
  engagement: EngagementScraper,
  revenue: RevenueScraper,
  addon_content: AddonContentScraper,
  funnel: FunnelScraper,
};

function usage(): never {
  throw new Error(
    'Usage: npx ts-node -r tsconfig-paths/register src/scripts/direct-panel-backfill.ts ' +
    '--product <meta_app_id> --start YYYY-MM-DD --end YYYY-MM-DD --panel engagement|revenue|addon_content|funnel ' +
    '[--attribution "last-touch surface"|"event surface"] [--ignore-local-cooldown]',
  );
}

function parseArgs(argv: string[]): Args {
  const out: Partial<Args> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--product' && value) {
      out.productId = value;
      i += 1;
    } else if (key === '--start' && value) {
      out.start = value;
      i += 1;
    } else if (key === '--end' && value) {
      out.end = value;
      i += 1;
    } else if (key === '--panel' && value) {
      if (!['engagement', 'revenue', 'addon_content', 'funnel'].includes(value)) usage();
      out.panel = value as DirectPanel;
      i += 1;
    } else if (key === '--attribution' && value) {
      if (value !== 'last-touch surface' && value !== 'event surface') usage();
      out.attribution = value as FunnelAttribution;
      i += 1;
    } else if (key === '--ignore-local-cooldown') {
      out.ignoreLocalCooldown = true;
    }
  }

  if (!out.productId || !out.start || !out.end || !out.panel) usage();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.start) || !/^\d{4}-\d{2}-\d{2}$/.test(out.end)) usage();
  return { ignoreLocalCooldown: false, ...out } as Args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.ignoreLocalCooldown) {
    bypassCurrentCooldownForProcess();
  }
  const product = ProductModel.findById(args.productId);
  if (!product) throw new Error(`Product not found in DB: ${args.productId}`);

  const authStatus = await AuthService.getStatus();
  if (!authStatus.loggedIn) throw new Error('Meta auth is not valid; refresh cookies/login first');

  const cookies = CookieManager.load();
  if (!cookies?.length) throw new Error('No Meta cookies available');

  const runId = `direct-panel-${args.panel}-${args.end}-${Date.now()}`;
  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  page.setDefaultTimeout(90_000);

  try {
    logger.info(`[direct-panel] ${product.name} ${args.panel} ${args.start}..${args.end}`);
    const scraper = SCRAPERS[args.panel];
    const result = await scraper.scrape(page, product, {
      dateRange: { startDate: args.start, endDate: args.end },
      funnelAttribution: args.panel === 'funnel' ? (args.attribution ?? 'last-touch surface') : undefined,
    });
    const persisted = persistPanelData(result, runId);
    console.log(JSON.stringify({
      ok: persisted.success,
      product: product.name,
      productId: product.id,
      panel: args.panel,
      start: args.start,
      end: args.end,
      runId,
      downloads: result.downloads?.length ?? 0,
      duration_ms: result.duration_ms,
      error: persisted.error,
      data: result.data,
    }, null, 2));
    if (!persisted.success) process.exitCode = 1;
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
    await closeBrowser().catch(() => undefined);
    closeDb();
  }
}

main().catch(async err => {
  console.error('[direct-panel-backfill] fatal:', err instanceof Error ? err.stack ?? err.message : err);
  await closeBrowser().catch(() => undefined);
  closeDb();
  process.exit(1);
});
