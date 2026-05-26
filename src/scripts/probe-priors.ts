/**
 * probe-priors — detect whether Meta has started serving data for weeks
 * BEFORE a product's declared firstSnapshot floor.
 *
 * Use case: ProductProfile.panels.{x}.firstSnapshot is set conservatively
 * based on historical observation. Meta occasionally backfills old data into
 * previously-empty weeks, or onboarding pre-data shifts. If we never re-probe,
 * the scraper keeps skipping weeks that ARE now available.
 *
 * Read-only — does NOT persist to panel_* tables. Just opens the panel page
 * for the probe week, runs the existing download function, and reports
 * "had CSV content" or "still empty".
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/probe-priors.ts \
 *     --product 6743334779111805 [--depth 8] [--panels funnel,engagement]
 *
 * Defaults: depth 8 weeks back from each panel's declared floor; all 4
 * CSV-based panels (overview is JSON-only and not probed here).
 *
 * Side effects:
 *   - Sends ~depth × len(panels) page.goto requests to Meta. At default
 *     (8 × 4 = 32) per product it's modest, but DON'T run for many products
 *     in parallel — Meta will throttle.
 *   - Writes a 1-line "[probe]" log per attempt.
 *
 * Caveat: existing download functions already do a navigation-reset on empty
 * results. A probe that resets once before declaring "empty" is the more
 * conservative answer; an absolutely-empty probe (no resets, just one open
 * + read) would be cheaper but might false-negative on transient overlays.
 * We keep the reset on by default — small probes shouldn't be optimized at
 * the cost of false negatives.
 */

import { logger } from '@config/logger';
import { AuthService } from '@services/authService';
import { CookieManager } from '@meta/cookieManager';
import { getBrowserContext } from '@meta/browser';
import { humanPause } from '@meta/pacing';
import {
  addDays,
  formatDate,
  parseLocalDate,
  type AnalyticsDateRangeInput,
} from '@meta/urls';
import {
  getProductProfile,
  resolveFirstSnapshot,
  type ProductProfile,
} from '@products/index';
import { ProductModel } from '@models/productModel';
import {
  downloadFunnelCsvs,
  downloadRevenueCsvs,
  downloadAddonContentCsvs,
  downloadEngagementCsvs,
  type PanelDownloadResult,
} from '@scraper/analyticsCsvClient';

type ProbePanel = keyof ProductProfile['panels'];

interface ProbeArgs {
  productId: string;
  depth: number;
  panels: ProbePanel[];
}

function parseArgs(argv: string[]): ProbeArgs {
  let productId = '';
  let depth = 8;
  let panels: ProbePanel[] = ['revenue', 'addon', 'engagement', 'funnel'];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === '--product' && next) { productId = next; i += 1; }
    else if (a === '--depth' && next) { depth = parseInt(next, 10); i += 1; }
    else if (a === '--panels' && next) {
      panels = next.split(',').map(p => p.trim()) as ProbePanel[];
      i += 1;
    }
  }
  if (!productId) throw new Error('--product <id> required');
  if (Number.isNaN(depth) || depth < 1 || depth > 26) {
    throw new Error('--depth must be 1..26 weeks');
  }
  return { productId, depth, panels };
}

function weeksBefore(anchor: string, count: number): string[] {
  const anchorDate = parseLocalDate(anchor);
  if (!anchorDate) return [];
  const out: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    out.push(formatDate(addDays(anchorDate, -7 * i)));
  }
  return out;
}

interface Finding {
  panel: ProbePanel;
  weekEnd: string;
  weekStart: string;
  hasData: boolean;
  detail?: string;
}

async function probeOne(
  page: import('playwright').Page,
  product: { id: string; name?: string; product_type?: string; scraper_flags?: unknown },
  panel: ProbePanel,
  dateRange: AnalyticsDateRangeInput,
): Promise<{ hasData: boolean; detail?: string }> {
  let result: PanelDownloadResult;
  try {
    switch (panel) {
      case 'revenue':    result = await downloadRevenueCsvs(page, product as any, dateRange); break;
      case 'addon':      result = await downloadAddonContentCsvs(page, product as any, dateRange); break;
      case 'engagement': result = await downloadEngagementCsvs(page, product as any, dateRange); break;
      case 'funnel':     result = await downloadFunnelCsvs(page, product as any, { dateRange, attribution: 'event surface' }); break;
      case 'overview':   return { hasData: false, detail: 'overview uses JSON capture; not probed here' };
      default: return { hasData: false, detail: `unknown panel ${panel}` };
    }
  } catch (err) {
    return { hasData: false, detail: err instanceof Error ? err.message : String(err) };
  }
  const hasContent = result.downloads.some(d => (d.content ?? '').trim().length > 0);
  const sizes = result.downloads.map(d => (d.content ?? '').length).filter(n => n > 0);
  const detail = hasContent
    ? `${result.downloads.length} CSVs, ${sizes.length} non-empty (sizes ${sizes.join('/')})`
    : `${result.downloads.length} CSVs, 0 non-empty`;
  return { hasData: hasContent, detail };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const profile = getProductProfile(args.productId);
  if (!profile) {
    throw new Error(`No ProductProfile registered for ${args.productId} — declare in src/products/byId/`);
  }
  const product = ProductModel.findById(args.productId);
  if (!product) throw new Error(`Product ${args.productId} not in DB`);

  const authStatus = await AuthService.getStatus();
  if (!authStatus.loggedIn) throw new Error('Auth not valid; run manual-login.ts to refresh cookies');
  const cookies = CookieManager.load();
  if (!cookies) throw new Error('No cookies available');

  // Build the probe matrix: for each requested panel, depth weeks before the floor.
  const matrix: { panel: ProbePanel; weekEnd: string; weekStart: string; declaredFloor: string }[] = [];
  for (const panel of args.panels) {
    const floor = resolveFirstSnapshot(profile, panel);
    if (!floor) {
      logger.info(`[probe] ${panel}: no firstSnapshot declared in profile; skipping`);
      continue;
    }
    if (profile.panels[panel].unavailable) {
      logger.info(`[probe] ${panel}: declared unavailable for ${profile.name}; skipping`);
      continue;
    }
    for (const weekEnd of weeksBefore(floor, args.depth)) {
      const weekStart = formatDate(addDays(parseLocalDate(weekEnd)!, -6));
      matrix.push({ panel, weekEnd, weekStart, declaredFloor: floor });
    }
  }
  if (!matrix.length) {
    logger.warn('[probe] empty matrix — nothing to probe');
    return;
  }

  logger.info(`[probe] ${profile.name} (${profile.id}): probing ${matrix.length} (panel, week) tuples`);
  logger.warn(`[probe] this sends ${matrix.length} Meta page navigations + downloads — do not run in parallel for multiple products`);

  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  const findings: Finding[] = [];

  try {
    for (let i = 0; i < matrix.length; i += 1) {
      const cell = matrix[i];
      if (i > 0) {
        await humanPause('week', `probe ${cell.panel} ${cell.weekEnd}`);
      }
      const dateRange: AnalyticsDateRangeInput = { startDate: cell.weekStart, endDate: cell.weekEnd };
      logger.info(`[probe] ${cell.panel} ${cell.weekStart}..${cell.weekEnd} (declared floor: ${cell.declaredFloor})`);
      const { hasData, detail } = await probeOne(page, product as any, cell.panel, dateRange);
      findings.push({ panel: cell.panel, weekEnd: cell.weekEnd, weekStart: cell.weekStart, hasData, detail });
      logger.info(`[probe]  → ${hasData ? 'HAS DATA' : 'empty'} (${detail ?? ''})`);
    }
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
    logger.info('[probe] browser closed');
  }

  // Summary
  const surprising = findings.filter(f => f.hasData);
  console.log('\n=== Probe summary ===');
  console.log(`Product: ${profile.name} (${profile.id})`);
  console.log(`Probed: ${findings.length} (panel, week) tuples`);
  console.log(`Surprising HAS-DATA finds before declared floor: ${surprising.length}`);
  if (surprising.length > 0) {
    for (const f of surprising) {
      console.log(`  ${f.panel.padEnd(12)} ${f.weekEnd}  ${f.detail ?? ''}`);
    }
    console.log('\nConsider extending firstSnapshot in src/products/byId/ to capture these.');
  } else {
    console.log('All probed weeks remain empty. Declared floors are still accurate.');
  }
}

main().catch(err => {
  // eslint-disable-next-line no-console
  console.error('[probe-priors] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
