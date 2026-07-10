/**
 * Repair monthly revenue baselines from existing weekly daily series.
 *
 * Some DOM-only monthly revenue captures returned zero for 2026-04/05 while
 * the weekly CSV-backed rows contain valid daily revenue. This script rebuilds
 * monthly scalar revenue fields from the weekly ts_* arrays and promotes the
 * repaired monthly rows back into shadow_timeseries.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/repair-monthly-revenue-from-weekly.ts --months 2026-04,2026-05 --execute
 */
import '../config/database';
import { getDb } from '@config/database';
import { ProductModel } from '@models/productModel';
import { RevenueModel } from '@models/revenueModel';
import { promotePanel } from '@workers/promoter';

type Args = {
  months: string[];
  execute: boolean;
};

type RevenueAgg = {
  total_revenue: number;
  gross_revenue: number;
  net_revenue: number;
  app_sales_revenue: number;
  addon_revenue: number;
  total_refunds: number;
  app_refunds: number;
  addon_refunds: number;
  copies_sold: number;
  app_entitlements: number;
  addon_entitlements: number;
  key_entitlements: number;
};

function parseArgs(): Args {
  const args = process.argv.slice(2);
  const out: Args = { months: ['2026-04', '2026-05'], execute: false };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--execute') out.execute = true;
    if (args[i] === '--months' && args[i + 1]) {
      out.months = args[i + 1].split(',').map(s => s.trim()).filter(Boolean);
      i += 1;
    }
  }
  return out;
}

function monthStart(month: string): string {
  return `${month}-01`;
}

function monthEnd(month: string): string {
  const [year, mon] = month.split('-').map(Number);
  return new Date(Date.UTC(year, mon, 0)).toISOString().slice(0, 10);
}

function safeJson<T>(raw: unknown): T | null {
  if (!raw || typeof raw !== 'string') return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function inMonth(date: unknown, month: string): boolean {
  return typeof date === 'string' && date.slice(0, 7) === month;
}

function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

function aggregateRevenue(productId: string, month: string): RevenueAgg | null {
  const rows = getDb().prepare(`
    SELECT ts_total_revenue, ts_entitlement_grants, ts_addon_revenue, ts_addon_entitlements, ts_copies_sold
    FROM panel_revenue
    WHERE product_id = ? AND period_days = 7
      AND snapshot_date >= ? AND snapshot_date <= ?
  `).all(productId, monthStart(month), monthEnd(month)) as Array<Record<string, string | null>>;
  if (!rows.length) return null;

  const out: RevenueAgg = {
    total_revenue: 0,
    gross_revenue: 0,
    net_revenue: 0,
    app_sales_revenue: 0,
    addon_revenue: 0,
    total_refunds: 0,
    app_refunds: 0,
    addon_refunds: 0,
    copies_sold: 0,
    app_entitlements: 0,
    addon_entitlements: 0,
    key_entitlements: 0,
  };
  let saw = false;

  for (const row of rows) {
    const revenueRows = safeJson<Array<Record<string, unknown>>>(row.ts_total_revenue);
    if (Array.isArray(revenueRows)) {
      for (const pt of revenueRows) {
        if (!inMonth(pt.date, month)) continue;
        saw = true;
        const value = num(pt.revenue);
        const component = pt.component === 'addon' ? 'addon' : 'app';
        if (pt.type === 'refunds') {
          out.total_refunds += value;
          if (component === 'addon') out.addon_refunds += value;
          else out.app_refunds += value;
        } else {
          out.total_revenue += value;
          out.gross_revenue += value;
          if (component === 'addon') out.addon_revenue += value;
          else out.app_sales_revenue += value;
        }
      }
    }

    const grantRows = safeJson<Array<Record<string, unknown>>>(row.ts_entitlement_grants);
    if (Array.isArray(grantRows)) {
      for (const pt of grantRows) {
        if (!inMonth(pt.date, month)) continue;
        saw = true;
        const count = num(pt.count);
        out.app_entitlements += count;
        const reason = String(pt.grant_reason ?? '').toLowerCase();
        if (reason === 'copies sold') out.copies_sold += count;
        else out.key_entitlements += count;
      }
    }

    const copyRows = safeJson<Array<Record<string, unknown>>>(row.ts_copies_sold);
    if (Array.isArray(copyRows) && copyRows.length) {
      let copies = 0;
      for (const pt of copyRows) {
        if (!inMonth(pt.date, month)) continue;
        saw = true;
        copies += num(pt.value);
      }
      if (copies > 0) out.copies_sold = copies;
    }

    const addonRows = safeJson<Array<Record<string, unknown>>>(row.ts_addon_revenue);
    if (Array.isArray(addonRows)) {
      for (const pt of addonRows) {
        if (!inMonth(pt.date, month)) continue;
        saw = true;
        out.addon_entitlements += num(pt.entitlements);
      }
    }

    const addonEntRows = safeJson<Array<Record<string, unknown>>>(row.ts_addon_entitlements);
    if (Array.isArray(addonEntRows) && addonEntRows.length) {
      let addonEntitlements = 0;
      for (const pt of addonEntRows) {
        if (!inMonth(pt.date, month)) continue;
        saw = true;
        addonEntitlements += num(pt.value);
      }
      if (addonEntitlements > 0) out.addon_entitlements = addonEntitlements;
    }
  }

  out.total_revenue = round2(out.total_revenue);
  out.gross_revenue = round2(out.gross_revenue);
  out.total_refunds = round2(out.total_refunds);
  out.app_sales_revenue = round2(out.app_sales_revenue);
  out.addon_revenue = round2(out.addon_revenue);
  out.app_refunds = round2(out.app_refunds);
  out.addon_refunds = round2(out.addon_refunds);
  out.net_revenue = round2(out.gross_revenue - out.total_refunds);
  return saw ? out : null;
}

async function main(): Promise<void> {
  const args = parseArgs();
  const products = ProductModel.findAll().filter(p => p.product_type !== 'free_referral');
  const updates: Array<{ productId: string; productName: string; month: string; end: string; agg: RevenueAgg }> = [];

  for (const product of products) {
    for (const month of args.months) {
      const agg = aggregateRevenue(product.id, month);
      if (!agg || agg.gross_revenue <= 0) continue;
      const end = monthEnd(month);
      const existing = getDb().prepare(`
        SELECT total_revenue, gross_revenue, net_revenue
        FROM panel_revenue
        WHERE product_id = ? AND snapshot_date = ? AND period_days BETWEEN 28 AND 31
      `).get(product.id, end) as { total_revenue: number | null; gross_revenue: number | null; net_revenue: number | null } | undefined;
      if (existing && Number(existing.gross_revenue || existing.total_revenue || existing.net_revenue || 0) > 0) continue;
      updates.push({ productId: product.id, productName: product.name, month, end, agg });
    }
  }

  for (const u of updates) {
    console.log(`${args.execute ? 'repair' : 'would repair'} ${u.productName} ${u.month}: gross=$${u.agg.gross_revenue.toFixed(2)} net=$${u.agg.net_revenue.toFixed(2)}`);
    if (!args.execute) continue;
    RevenueModel.upsert({
      product_id: u.productId,
      snapshot_date: u.end,
      period_days: Number(u.end.slice(8, 10)),
      run_id: `repair-monthly-revenue-from-weekly-${new Date().toISOString()}`,
      total_revenue: u.agg.total_revenue,
      gross_revenue: u.agg.gross_revenue,
      net_revenue: u.agg.net_revenue,
      app_sales_revenue: u.agg.app_sales_revenue || undefined,
      addon_revenue: u.agg.addon_revenue || undefined,
      total_refunds: u.agg.total_refunds,
      app_refunds: u.agg.app_refunds,
      addon_refunds: u.agg.addon_refunds,
      copies_sold: u.agg.copies_sold || undefined,
      app_entitlements: u.agg.app_entitlements || undefined,
      addon_entitlements: u.agg.addon_entitlements || undefined,
      key_entitlements: u.agg.key_entitlements || undefined,
    });
    promotePanel('revenue', u.productId, u.end, Number(u.end.slice(8, 10)));
  }

  console.log(`${args.execute ? 'repaired' : 'planned'}=${updates.length}`);
  if (!args.execute) console.log('dry run only; rerun with --execute to write changes');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
