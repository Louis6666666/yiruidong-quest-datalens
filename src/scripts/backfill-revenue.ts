/**
 * backfill-revenue — generic per-product weekly revenue backfill.
 *
 *   PRODUCT_ID=<id> RANGE_FROM=<YYYY-MM-DD Sunday> RANGE_TO=<YYYY-MM-DD Sunday> \
 *     npx ts-node -r tsconfig-paths/register --transpile-only \
 *     src/scripts/backfill-revenue.ts
 *
 * RANGE_FROM/TO are inclusive Sunday week-ends. Iterates Sundays in order,
 * skipping weeks already covered in raw_downloads (>=5 CSV labels). Iter 1 of
 * each fresh-browser session lands "dirty" 28-day-default data on its target
 * snapshot row (Meta cold-load quirk) — this is a known cost per the per-
 * session priming protocol; iter 2..N land correct target-window data via
 * picker fail + URL fallback.
 *
 * Backfill orchestration accepts iter-1 dirty by treating its snapshot as a
 * sacrificial slot (UNIQUE upsert will overwrite if the same week appears
 * later in a separate run). For per-week-clean backfills, queue the same
 * week TWICE separated by an in-between week.
 *
 * No iter-N+1 re-fetch — operator 2026-05-25 test proved that path also
 * lands dirty data on the re-fetched week.
 */

import { logger } from '@config/logger';
import { getDb } from '@config/database';
import { AuthService } from '@services/authService';
import { CookieManager } from '@meta/cookieManager';
import { getBrowserContext } from '@meta/browser';
import { humanPause, assertNotCoolingDown } from '@meta/pacing';
import { RateLimitError } from '@meta/rateLimit';
import { downloadRevenueCsvs } from '@collectors/revenue';
import { ProductModel } from '@models/productModel';
import { RawDownloadModel } from '@models/rawDownloadModel';

const PRODUCT_ID = process.env.PRODUCT_ID;
const RANGE_FROM = process.env.RANGE_FROM;
const RANGE_TO   = process.env.RANGE_TO;
const FORCE_REFETCH = process.env.FORCE_REFETCH === '1';
if (!PRODUCT_ID || !RANGE_FROM || !RANGE_TO) {
  console.error('Missing required env: PRODUCT_ID, RANGE_FROM, RANGE_TO (YYYY-MM-DD Sundays)');
  process.exit(2);
}

interface ScrapeTarget {
  startDate: string;
  endDate: string;
  periodDays: number;
  snapshotDate: string;
  label: string;
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}
function fmt(date: Date): string {
  const y = date.getFullYear(), m = String(date.getMonth() + 1).padStart(2, '0'), d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function weeklyTargets(firstSundayIso: string, lastSundayIso: string): ScrapeTarget[] {
  const out: ScrapeTarget[] = [];
  let sunday = new Date(firstSundayIso + 'T00:00:00');
  const last  = new Date(lastSundayIso + 'T00:00:00');
  while (sunday <= last) {
    const monday = addDays(sunday, -6);
    out.push({
      startDate: fmt(monday),
      endDate: fmt(sunday),
      periodDays: 7,
      snapshotDate: fmt(sunday),
      label: `weekly ${fmt(monday)}..${fmt(sunday)}`,
    });
    sunday = addDays(sunday, 7);
  }
  return out;
}

function alreadyCovered(target: ScrapeTarget): boolean {
  const db = getDb();
  const row = db.prepare(
    `SELECT COUNT(DISTINCT label) AS n FROM raw_downloads
     WHERE product_id=? AND panel='revenue' AND snapshot_date=? AND period_days=?`,
  ).get(PRODUCT_ID, target.snapshotDate, target.periodDays) as { n: number };
  return row.n >= 5;
}

async function main(): Promise<void> {
  const authStatus = await AuthService.getStatus();
  if (!authStatus.loggedIn) throw new Error('Auth not valid; run manual-login.ts to refresh cookies');
  const cookies = CookieManager.load();
  if (!cookies) throw new Error('No cookies available');

  const product = ProductModel.findById(PRODUCT_ID!);
  if (!product) throw new Error(`Product ${PRODUCT_ID} not in DB`);

  const all = weeklyTargets(RANGE_FROM!, RANGE_TO!);
  const todo = FORCE_REFETCH ? all : all.filter(t => !alreadyCovered(t));
  const skipped = all.length - todo.length;
  const runId = `backfill-${PRODUCT_ID}-${new Date().toISOString().slice(0, 10)}`;
  logger.info(`[backfill-revenue] product=${product.name ?? PRODUCT_ID} range=${RANGE_FROM}..${RANGE_TO} total=${all.length} skip=${skipped} todo=${todo.length} force=${FORCE_REFETCH} runId=${runId}`);

  if (!todo.length) {
    logger.info('[backfill-revenue] nothing to do; exiting');
    return;
  }

  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  let cleanExit = true;
  const results: { label: string; status: 'ok' | 'empty' | 'error'; n_csvs: number; note?: string }[] = [];

  try {
    for (let i = 0; i < todo.length; i += 1) {
      const t = todo[i];
      if (i > 0) {
        try { assertNotCoolingDown(); } catch (err) {
          if (err instanceof RateLimitError) {
            logger.warn(`[backfill-revenue] cooldown active; halting remaining ${todo.length - i} targets`);
            cleanExit = false; break;
          }
          throw err;
        }
        await humanPause('week', `→ ${t.label}`);
      }
      logger.info(`[backfill-revenue] (${i + 1}/${todo.length}) ${t.label}`);

      let result;
      try {
        result = await downloadRevenueCsvs(page, product, { startDate: t.startDate, endDate: t.endDate });
      } catch (err) {
        cleanExit = false;
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[backfill-revenue] ${t.label} failed: ${msg}`);
        results.push({ label: t.label, status: 'error', n_csvs: 0, note: msg });
        if (err instanceof RateLimitError) break;
        continue;
      }

      const goodCsvs = (result.downloads || []).filter(d => (d.content || '').trim().length > 0);
      if (!goodCsvs.length) {
        logger.warn(`[backfill-revenue] ${t.label} returned 0 useful CSVs`);
        results.push({ label: t.label, status: 'empty', n_csvs: 0 });
        continue;
      }

      const now = new Date().toISOString();
      RawDownloadModel.upsertBatch(
        goodCsvs.map(dl => ({
          product_id: PRODUCT_ID!,
          panel: 'revenue' as const,
          snapshot_date: t.snapshotDate,
          period_days: t.periodDays,
          label: dl.label,
          filename: dl.filename,
          content: dl.content,
          downloaded_at: now,
          run_id: runId,
        })),
      );
      logger.info(`[backfill-revenue] ${t.label} archived ${goodCsvs.length} CSVs`);
      results.push({ label: t.label, status: 'ok', n_csvs: goodCsvs.length });
    }
  } finally {
    if (cleanExit) {
      await page.close().catch(() => undefined);
      await context.close().catch(() => undefined);
      logger.info('[backfill-revenue] browser closed (clean exit)');
    } else {
      logger.warn('[backfill-revenue] anomaly — leaving browser open for inspection');
    }
  }

  const ok = results.filter(r => r.status === 'ok').length;
  const empty = results.filter(r => r.status === 'empty').length;
  const errs = results.filter(r => r.status === 'error').length;
  console.log('\n=== Backfill summary ===');
  console.log(`Product: ${product.name ?? PRODUCT_ID}`);
  console.log(`OK: ${ok}, empty: ${empty}, errors: ${errs} (of ${results.length} attempted)`);
  console.log('\nNext: rebuild panel_revenue + promote shadow:');
  console.log(`  npx ts-node -r tsconfig-paths/register --transpile-only src/scripts/rebuild-revenue-from-raw.ts ${PRODUCT_ID}`);
  console.log(`  npx ts-node -r tsconfig-paths/register --transpile-only src/scripts/promote-all-to-shadow.ts`);
}

main().then(() => process.exit(0)).catch(err => {
  console.error(err);
  process.exit(1);
});
