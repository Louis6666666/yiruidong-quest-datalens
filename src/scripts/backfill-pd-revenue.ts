/**
 * backfill-pd-revenue — one-shot scrape of PD revenue panel for the 9 weeks
 * before our existing data (panel_revenue starts at 2024-11-10 Sunday).
 *
 *   - Weekly target range: 2024-09-08 .. 2024-11-03  (9 Sundays)
 *
 * Monthly backfill is intentionally OUT OF SCOPE for this script — Meta's
 * monthly view ignored ?start/?end URL params in the 2026-05-22 attempt and
 * returned "Last 28 days" data, polluting the archive. Monthly will be a
 * separate task once we sort out the in-page date picker + per-button
 * anchoring for selective pie-only downloads.
 *
 *   npx ts-node -r tsconfig-paths/register --transpile-only src/scripts/backfill-pd-revenue.ts
 *
 * Reads existing raw_downloads to detect what's already there and skip.
 * On completion, rebuild-revenue-from-raw.ts should be run to populate
 * panel_revenue rows from the new raw CSVs.
 */

import { logger } from '@config/logger';
import { getDb } from '@config/database';
import { AuthService } from '@services/authService';
import { CookieManager } from '@meta/cookieManager';
import { getBrowserContext } from '@meta/browser';
import { humanPause, assertNotCoolingDown } from '@meta/pacing';
import { RateLimitError } from '@meta/rateLimit';
import { openAnalyticsPanel } from '@scraper/analyticsCsvClient';
import { downloadRevenueCsvs } from '@collectors/revenue';
import { ProductModel } from '@models/productModel';
import { RawDownloadModel } from '@models/rawDownloadModel';

const PRODUCT_ID = '6743334779111805';  // Pixel Dungeon

interface ScrapeTarget {
  startDate: string;
  endDate: string;
  periodDays: number;   // 7 weekly, 28-31 monthly
  snapshotDate: string; // PK in panel_revenue
  label: string;        // for logs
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

/** All Sun-aligned weekly snapshot_dates in [start, end] inclusive. */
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

/** A target is already covered if raw_downloads has at least 5 CSVs for this snapshot. */
function alreadyCovered(target: ScrapeTarget): boolean {
  const db = getDb();
  const row = db.prepare(
    `SELECT COUNT(DISTINCT label) AS n FROM raw_downloads
     WHERE product_id=? AND panel='revenue' AND snapshot_date=? AND period_days=?`
  ).get(PRODUCT_ID, target.snapshotDate, target.periodDays) as { n: number };
  return row.n >= 5;
}

async function main(): Promise<void> {
  const authStatus = await AuthService.getStatus();
  if (!authStatus.loggedIn) throw new Error('Auth not valid; run manual-login.ts to refresh cookies');
  const cookies = CookieManager.load();
  if (!cookies) throw new Error('No cookies available');

  const product = ProductModel.findById(PRODUCT_ID);
  if (!product) throw new Error(`Product ${PRODUCT_ID} not in DB`);

  // Targets — 2-week minimal validation run (per operator 2026-05-25):
  // iter 1 (2024-09-08) primes the session and is expected to produce dirty
  // 28-day-default data; iter 2 (2024-09-15) is the real test that the
  // original flow works (URL params honored after iter 1's download batch).
  const weekly = weeklyTargets('2024-09-08', '2024-09-15');   // 2 weeks
  const all = weekly;
  // Skip the alreadyCovered filter for this validation: we intentionally
  // re-fetch both weeks (09-08 was dirty, 09-15 was clean — re-fetch will
  // re-upsert with same target window and let us verify the flow works).
  const todo = all;
  logger.info(`[backfill-pd-revenue] VALIDATION RUN: ${all.length} weekly targets, alreadyCovered bypass`);

  if (!todo.length) {
    logger.info('[backfill-pd-revenue] nothing to do; exiting');
    return;
  }

  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  let cleanExit = true;
  const results: { label: string; status: 'ok' | 'empty' | 'error'; n_csvs: number; note?: string }[] = [];

  // Inline helper: persist a single week's downloads to raw_downloads.
  const persistWeek = (t: ScrapeTarget, downloads: { label: string; filename: string; content: string }[]) => {
    const goodCsvs = downloads.filter(d => (d.content || '').trim().length > 0);
    if (!goodCsvs.length) return 0;
    const now = new Date().toISOString();
    RawDownloadModel.upsertBatch(
      goodCsvs.map(dl => ({
        product_id: PRODUCT_ID,
        panel: 'revenue' as const,
        snapshot_date: t.snapshotDate,
        period_days: t.periodDays,
        label: dl.label,
        filename: dl.filename,
        content: dl.content,
        downloaded_at: now,
        run_id: 'backfill-pd-revenue-2026-05-22',
      })),
    );
    return goodCsvs.length;
  };

  try {
    for (let i = 0; i < todo.length; i += 1) {
      const t = todo[i];
      if (i > 0) {
        try { assertNotCoolingDown(); } catch (err) {
          if (err instanceof RateLimitError) {
            logger.warn(`[backfill-pd-revenue] cooldown active; halting remaining ${todo.length - i} targets`);
            cleanExit = false; break;
          }
          throw err;
        }
        await humanPause('week', `→ ${t.label}`);
      }
      logger.info(`[backfill-pd-revenue] (${i + 1}/${todo.length}) ${t.label}`);

      let result;
      try {
        result = await downloadRevenueCsvs(page, product, { startDate: t.startDate, endDate: t.endDate });
      } catch (err) {
        cleanExit = false;
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[backfill-pd-revenue] ${t.label} failed: ${msg}`);
        results.push({ label: t.label, status: 'error', n_csvs: 0, note: msg });
        // For anomaly per memory feedback_anomaly_stop_preserve_report: stop.
        if (err instanceof RateLimitError) break;
        continue;
      }

      const goodCsvs = (result.downloads || []).filter(d => (d.content || '').trim().length > 0);
      if (!goodCsvs.length) {
        logger.warn(`[backfill-pd-revenue] ${t.label} returned 0 useful CSVs`);
        results.push({ label: t.label, status: 'empty', n_csvs: 0 });
        continue;
      }

      // Persist raw CSVs only (no panel_revenue write; the rebuild script
      // populates panel_revenue from raw_downloads at the end).
      const n = persistWeek(t, result.downloads || []);
      logger.info(`[backfill-pd-revenue] ${t.label} archived ${n} CSVs`);
      results.push({ label: t.label, status: 'ok', n_csvs: n });
    }

    // iter N+1 — re-fetch todo[0] to overwrite iter-1's dirty 28-day-default
    // data with clean target-window data. By now the session is warmed
    // (subsequent gotos honor URL date params), so this re-fetch lands clean
    // and the upsert overwrites the dirty row via UNIQUE(product_id, panel,
    // snapshot_date, period_days, label). Net effect: zero dirty rows in DB,
    // total cost = +1 week of downloads.
    if (cleanExit && todo.length >= 1) {
      const w1 = todo[0];
      try {
        assertNotCoolingDown();
        await humanPause('week', `→ ${w1.label} [iter-1 re-fetch]`);
        logger.info(`[backfill-pd-revenue] iter-N+1 re-fetch of ${w1.label} (overwrites iter-1 dirty data)`);
        const refetched = await downloadRevenueCsvs(page, product, { startDate: w1.startDate, endDate: w1.endDate });
        const n = persistWeek(w1, refetched.downloads || []);
        logger.info(`[backfill-pd-revenue] iter-N+1 re-fetch archived ${n} CSVs (overwrote iter-1)`);
      } catch (err) {
        cleanExit = false;
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[backfill-pd-revenue] iter-N+1 re-fetch failed: ${msg}; iter-1 data left as dirty`);
      }
    }
  } finally {
    if (cleanExit) {
      await page.close().catch(() => undefined);
      await context.close().catch(() => undefined);
      logger.info('[backfill-pd-revenue] browser closed (clean exit)');
    } else {
      logger.warn('[backfill-pd-revenue] anomaly — leaving browser open for inspection');
    }
  }

  // Summary
  const ok = results.filter(r => r.status === 'ok').length;
  const empty = results.filter(r => r.status === 'empty').length;
  const errs = results.filter(r => r.status === 'error').length;
  console.log('\n=== Backfill summary ===');
  console.log(`OK: ${ok}, empty: ${empty}, errors: ${errs} (of ${results.length} attempted)`);
  for (const r of results) {
    const mark = r.status === 'ok' ? '✓' : r.status === 'empty' ? '○' : '✗';
    console.log(`  ${mark} ${r.label.padEnd(28)} ${r.n_csvs} CSVs ${r.note ? `[${r.note}]` : ''}`);
  }
  console.log('\nNext: npx ts-node -r tsconfig-paths/register --transpile-only src/scripts/rebuild-revenue-from-raw.ts 6743334779111805');
}

main().catch(err => {
  // eslint-disable-next-line no-console
  console.error('[backfill-pd-revenue] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
