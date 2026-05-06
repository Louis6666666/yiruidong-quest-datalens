/**
 * verifyBackfillCoverage — DB-side gap verifier for the historical backfill.
 *
 * Purpose: tell the truth about whether the database actually has the data
 * the backfill queue *claimed* it collected. The Hermes wrapper currently
 * declares "complete" when `backfill_queue.json` is empty, but queue empty
 * is a planning-layer fact, not a data-layer fact (see
 * docs/backfill-postmortem-2026-04-29.md §4.1). This script is the DB-layer
 * source of truth.
 *
 * For each (product, panel, week) tuple in the expected coverage, it reports:
 *   - "raw_missing"  → no raw_downloads row at all
 *   - "raw_empty"    → raw rows exist but every CSV body is empty
 *   - "panel_missing"→ raw OK, but panel_* table has no row
 *   - "panel_zero"   → panel_* row exists but every scalar is 0/empty (the
 *                      Pixel Dungeon 2025-11-02 failure mode)
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/verifyBackfillCoverage.ts \
 *     [--product=<id>] [--start=YYYY-MM-DD] [--end=YYYY-MM-DD] [--json]
 *
 * Exit codes:
 *   0  — no gaps for the requested scope
 *   1  — at least one gap found
 *   2  — usage / configuration error
 */

import { getDb } from '@config/database';
import { ProductModel } from '@models/productModel';

const db = getDb();
import { PANEL_MATRIX } from '../workers/productPanelMatrix';
import type { PanelName, Product } from '../types/panels';

interface Gap {
  productId: string;
  productName: string;
  panel: PanelName;
  snapshotDate: string;
  reason: 'raw_missing' | 'raw_empty' | 'panel_missing' | 'panel_zero';
}

interface CliArgs {
  product?: string;
  start?: string;
  end?: string;
  json: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { json: false };
  for (const a of argv.slice(2)) {
    if (a === '--json') out.json = true;
    else if (a.startsWith('--product=')) out.product = a.slice('--product='.length);
    else if (a.startsWith('--start=')) out.start = a.slice('--start='.length);
    else if (a.startsWith('--end=')) out.end = a.slice('--end='.length);
    else {
      process.stderr.write(`Unknown arg: ${a}\n`);
      process.exit(2);
    }
  }
  return out;
}

function parseLocalDate(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function formatDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

/**
 * Build the list of Sunday snapshot dates for the expected week range.
 * Defaults: start = product's earliest raw_downloads snapshot_date if any,
 * else 2024-11-10 (project epoch); end = last completed Sunday before today.
 */
function buildExpectedWeeks(start: Date, end: Date): string[] {
  const weeks: string[] = [];
  const cursor = new Date(start);
  while (cursor.getDay() !== 0) cursor.setDate(cursor.getDate() + 1);
  const last = new Date(end);
  while (last.getDay() !== 0) last.setDate(last.getDate() - 1);
  while (cursor <= last) {
    weeks.push(formatDate(cursor));
    cursor.setDate(cursor.getDate() + 7);
  }
  return weeks;
}

interface RawCounts {
  csvCount: number;
  nonEmptyCount: number;
  withDataRows: number; // CSVs whose body has at least one data row beyond the header
}

function rawHasContent(row: RawCounts | undefined): { reason: Gap['reason'] | null } {
  if (!row || row.csvCount === 0) return { reason: 'raw_missing' };
  if (row.nonEmptyCount === 0) return { reason: 'raw_empty' };
  return { reason: null };
}

interface PanelRow {
  product_id: string;
  snapshot_date: string;
  totals_signature: string;
}

/**
 * For each panel table, return rows for (product, snapshot_date) plus a
 * "totals signature" string we use to detect the all-zero failure mode
 * cheaply without per-table column knowledge.
 */
function loadPanelRows(panel: PanelName, productId: string, weeks: string[]): Map<string, string> {
  const placeholders = weeks.map(() => '?').join(',');
  const params = [productId, ...weeks];
  let sql: string;
  switch (panel) {
    case 'overview':
      sql = `SELECT snapshot_date,
               COALESCE(lifetime_installs, 0) || ':' || COALESCE(lifetime_active_users, 0) || ':' ||
               COALESCE(period_installs, 0) || ':' || COALESCE(period_active_users, 0) AS sig
             FROM panel_overview WHERE product_id = ? AND snapshot_date IN (${placeholders})`;
      break;
    case 'funnel':
      sql = `SELECT snapshot_date, COALESCE(SUM(reach), 0) || ':' || COALESCE(SUM(clicks), 0) AS sig
             FROM panel_funnel WHERE product_id = ? AND snapshot_date IN (${placeholders})
             GROUP BY snapshot_date`;
      break;
    case 'revenue':
      sql = `SELECT snapshot_date,
               COALESCE(total_revenue, 0) || ':' || COALESCE(addon_revenue, 0) || ':' ||
               COALESCE(app_sales_revenue, 0) || ':' || COALESCE(total_entitlements, 0) AS sig
             FROM panel_revenue WHERE product_id = ? AND snapshot_date IN (${placeholders})`;
      break;
    case 'addon_content':
      sql = `SELECT snapshot_date,
               COALESCE(arpu, 0) || ':' || COALESCE(arppu, 0) || ':' || COALESCE(total_entitlements, 0) AS sig
             FROM panel_addon_content WHERE product_id = ? AND snapshot_date IN (${placeholders})`;
      break;
    case 'engagement':
      sql = `SELECT snapshot_date,
               COALESCE(active_users, 0) || ':' || COALESCE(avg_time_per_user_minutes, 0) AS sig
             FROM panel_engagement WHERE product_id = ? AND snapshot_date IN (${placeholders})`;
      break;
    default:
      return new Map();
  }
  try {
    const rows = db.prepare(sql).all(...params) as Array<{ snapshot_date: string; sig: string }>;
    return new Map(rows.map(r => [r.snapshot_date, r.sig]));
  } catch (err) {
    process.stderr.write(`[verify] panel ${panel} query failed: ${(err as Error).message}\n`);
    return new Map();
  }
}

function isZeroSignature(sig: string): boolean {
  // sig is "n:n:n..." — all components zero (numeric or "0.0") → all-zero row
  return sig.split(':').every(p => Number(p) === 0);
}

function loadRawCounts(productId: string, weeks: string[]): Map<string, Map<PanelName, RawCounts>> {
  const placeholders = weeks.map(() => '?').join(',');
  // with_data_rows counts CSVs whose body has at least one data row beyond
  // the header. We measure this as "the body contains > 1 newline" — a
  // header-only CSV has exactly one trailing newline; data rows add more.
  // Used to tell a real-zero week (header-only body) from a mapper failure
  // (data rows present but every panel scalar landed at 0).
  const rows = db.prepare(
    `SELECT panel, snapshot_date, COUNT(*) AS csv_count,
            SUM(CASE WHEN length(content) > 0 THEN 1 ELSE 0 END) AS non_empty,
            SUM(CASE WHEN length(content) - length(replace(content, char(10), '')) > 1 THEN 1 ELSE 0 END) AS with_data_rows
     FROM raw_downloads
     WHERE product_id = ? AND period_days = 7 AND snapshot_date IN (${placeholders})
     GROUP BY panel, snapshot_date`,
  ).all(productId, ...weeks) as Array<{ panel: PanelName; snapshot_date: string; csv_count: number; non_empty: number; with_data_rows: number }>;

  const out = new Map<string, Map<PanelName, RawCounts>>();
  for (const r of rows) {
    if (!out.has(r.snapshot_date)) out.set(r.snapshot_date, new Map());
    out.get(r.snapshot_date)!.set(r.panel, {
      csvCount: r.csv_count,
      nonEmptyCount: r.non_empty,
      withDataRows: r.with_data_rows,
    });
  }
  return out;
}

function verifyOne(product: Product, weeks: string[]): Gap[] {
  const allowedPanels = PANEL_MATRIX[product.product_type] ?? [];
  // Overview never has CSV downloads (uses dashboard JSON capture). It still
  // has a panel_overview row; we only check the panel layer for it.
  const csvPanels = allowedPanels.filter(p => p !== 'overview') as PanelName[];

  const rawByWeek = loadRawCounts(product.id, weeks);
  const panelRows = new Map<PanelName, Map<string, string>>();
  for (const panel of allowedPanels) {
    panelRows.set(panel, loadPanelRows(panel, product.id, weeks));
  }

  const gaps: Gap[] = [];
  for (const week of weeks) {
    for (const panel of allowedPanels) {
      const sig = panelRows.get(panel)!.get(week);
      if (csvPanels.includes(panel)) {
        const raw = rawByWeek.get(week)?.get(panel);
        const { reason } = rawHasContent(raw);
        if (reason) {
          gaps.push({ productId: product.id, productName: product.name, panel, snapshotDate: week, reason });
          continue;
        }
      }
      if (sig === undefined) {
        gaps.push({ productId: product.id, productName: product.name, panel, snapshotDate: week, reason: 'panel_missing' });
      } else if (isZeroSignature(sig)) {
        // A zero panel row is only a gap when the raw CSVs actually contained
        // data rows the mapper failed to parse. If every CSV body is header-
        // only (no data rows), zero is the truthful reading — early lifecycle
        // weeks for free_iap addon content, etc.
        const raw = csvPanels.includes(panel) ? rawByWeek.get(week)?.get(panel) : undefined;
        const realZero = raw && raw.withDataRows === 0;
        if (!realZero) {
          gaps.push({ productId: product.id, productName: product.name, panel, snapshotDate: week, reason: 'panel_zero' });
        }
      }
    }
  }
  return gaps;
}

function findEarliestWeekForProduct(productId: string): string | null {
  const row = db.prepare(
    `SELECT MIN(snapshot_date) AS d FROM raw_downloads WHERE product_id = ? AND period_days = 7`,
  ).get(productId) as { d: string | null };
  return row?.d ?? null;
}

function findLatestSundayBeforeToday(): Date {
  const t = new Date();
  const today = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  const dow = today.getDay();
  return addDays(today, -((dow + 0) || 7)); // last Sunday strictly before today
}

function main(): number {
  const args = parseArgs(process.argv);
  const products = args.product
    ? [ProductModel.findById(args.product)].filter((p): p is Product => Boolean(p))
    : ProductModel.findAll();

  if (!products.length) {
    process.stderr.write('No products to verify\n');
    return 2;
  }

  const defaultEnd = findLatestSundayBeforeToday();
  const defaultStart = parseLocalDate('2024-11-10'); // project epoch (first Sunday with data)

  const allGaps: Gap[] = [];
  const perProduct: Array<{ productId: string; name: string; weeks: number; gaps: number }> = [];

  for (const product of products) {
    let start: Date;
    if (args.start) {
      start = parseLocalDate(args.start);
    } else {
      // Per-product start: earliest raw_downloads week if any, else epoch.
      // This makes Lethal Animal's 19-week lifetime not show as 58-week gap.
      const earliest = findEarliestWeekForProduct(product.id);
      start = earliest ? parseLocalDate(earliest) : defaultStart;
    }
    const end = args.end ? parseLocalDate(args.end) : defaultEnd;
    const weeks = buildExpectedWeeks(start, end);
    const gaps = verifyOne(product, weeks);
    perProduct.push({ productId: product.id, name: product.name, weeks: weeks.length, gaps: gaps.length });
    allGaps.push(...gaps);
  }

  if (args.json) {
    process.stdout.write(JSON.stringify({ summary: perProduct, gaps: allGaps }, null, 2) + '\n');
  } else {
    process.stdout.write('Coverage summary:\n');
    for (const s of perProduct) {
      process.stdout.write(`  ${s.name} (${s.productId}): ${s.weeks} weeks expected, ${s.gaps} gaps\n`);
    }
    if (allGaps.length) {
      process.stdout.write('\nGaps:\n');
      for (const g of allGaps) {
        process.stdout.write(`  ${g.productName} ${g.panel} ${g.snapshotDate} — ${g.reason}\n`);
      }
    }
  }

  return allGaps.length === 0 ? 0 : 1;
}

const code = main();
process.exit(code);
