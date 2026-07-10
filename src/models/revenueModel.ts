import { getDb } from '@config/database';
import { projectRevenueToRaw } from '@services/rawMetricProjector';
import type { PanelRevenue, PanelRevenueInput } from '../types/panels';

function serialize(input: Partial<PanelRevenueInput>): Record<string, any> {
  return {
    ...input,
    // Scalar columns default to null when monthly mode (CSV-derived) doesn't
    // populate them. better-sqlite3 named params reject `undefined`.
    // ── New unambiguous fields (2026-05-22 spec) ──
    gross_revenue: input.gross_revenue ?? null,
    net_revenue: input.net_revenue ?? null,
    app_sales_revenue: input.app_sales_revenue ?? null,
    addon_revenue: input.addon_revenue ?? null,
    app_refunds: input.app_refunds ?? null,
    addon_refunds: input.addon_refunds ?? null,
    total_refunds: input.total_refunds ?? null,
    app_entitlements: input.app_entitlements ?? null,
    copies_sold: input.copies_sold ?? null,
    key_entitlements: input.key_entitlements ?? null,
    addon_entitlements: input.addon_entitlements ?? null,
    // ── Backward-compat mirrors (deprecated) ──
    total_revenue: input.total_revenue ?? input.gross_revenue ?? null,
    total_entitlements: input.total_entitlements ?? input.addon_entitlements ?? null,
    // ── JSON time series ──
    ts_total_revenue: input.ts_total_revenue ? JSON.stringify(input.ts_total_revenue) : null,
    ts_entitlement_grants: input.ts_entitlement_grants ? JSON.stringify(input.ts_entitlement_grants) : null,
    ts_addon_revenue: input.ts_addon_revenue ? JSON.stringify(input.ts_addon_revenue) : null,
    ts_addon_entitlements: input.ts_addon_entitlements ? JSON.stringify(input.ts_addon_entitlements) : null,
    addon_items: input.addon_items ? JSON.stringify(input.addon_items) : null,
    ts_refunds: input.ts_refunds ? JSON.stringify(input.ts_refunds) : null,
    ts_app_sales_revenue: input.ts_app_sales_revenue ? JSON.stringify(input.ts_app_sales_revenue) : null,
    ts_copies_sold: input.ts_copies_sold ? JSON.stringify(input.ts_copies_sold) : null,
    ts_refunds_by_reason: input.ts_refunds_by_reason ? JSON.stringify(input.ts_refunds_by_reason) : null,
    kpis: input.kpis ? JSON.stringify(input.kpis) : null,
  };
}

function deserialize(row: any): PanelRevenue {
  return {
    ...row,
    ts_total_revenue: row.ts_total_revenue ? JSON.parse(row.ts_total_revenue) : undefined,
    ts_entitlement_grants: row.ts_entitlement_grants ? JSON.parse(row.ts_entitlement_grants) : undefined,
    ts_addon_revenue: row.ts_addon_revenue ? JSON.parse(row.ts_addon_revenue) : undefined,
    ts_addon_entitlements: row.ts_addon_entitlements ? JSON.parse(row.ts_addon_entitlements) : undefined,
    addon_items: row.addon_items ? JSON.parse(row.addon_items) : undefined,
    ts_refunds: row.ts_refunds ? JSON.parse(row.ts_refunds) : undefined,
    ts_app_sales_revenue: row.ts_app_sales_revenue ? JSON.parse(row.ts_app_sales_revenue) : undefined,
    ts_copies_sold: row.ts_copies_sold ? JSON.parse(row.ts_copies_sold) : undefined,
    ts_refunds_by_reason: row.ts_refunds_by_reason ? JSON.parse(row.ts_refunds_by_reason) : undefined,
    kpis: row.kpis ? JSON.parse(row.kpis) : undefined,
  };
}

export const RevenueModel = {
  find(product_id: string, limit = 30): PanelRevenue[] {
    const rows = getDb()
      .prepare('SELECT * FROM panel_revenue WHERE product_id=? ORDER BY snapshot_date DESC LIMIT ?')
      .all(product_id, limit) as any[];
    return rows.map(deserialize);
  },

  findByDateRange(product_id: string, startDate: string, endDate: string): PanelRevenue[] {
    const rows = getDb()
      .prepare('SELECT * FROM panel_revenue WHERE product_id=? AND snapshot_date>=? AND snapshot_date<=? ORDER BY snapshot_date DESC')
      .all(product_id, startDate, endDate) as any[];
    return rows.map(deserialize);
  },

  findByDate(product_id: string, snapshot_date: string): PanelRevenue | undefined {
    const row = getDb()
      .prepare('SELECT * FROM panel_revenue WHERE product_id=? AND snapshot_date=?')
      .get(product_id, snapshot_date) as any;
    return row ? deserialize(row) : undefined;
  },

  upsert(input: PanelRevenueInput): void {
    const data = serialize(input);
    getDb().prepare(`
      INSERT INTO panel_revenue (
        product_id, snapshot_date, period_days,
        gross_revenue, net_revenue, app_sales_revenue, addon_revenue,
        app_refunds, addon_refunds, total_refunds,
        app_entitlements, copies_sold, key_entitlements, addon_entitlements,
        total_revenue, total_entitlements,
        ts_total_revenue, ts_entitlement_grants, ts_addon_revenue, ts_addon_entitlements,
        addon_items, ts_refunds,
        ts_app_sales_revenue, ts_copies_sold, ts_refunds_by_reason,
        kpis, run_id
      ) VALUES (
        @product_id, @snapshot_date, @period_days,
        @gross_revenue, @net_revenue, @app_sales_revenue, @addon_revenue,
        @app_refunds, @addon_refunds, @total_refunds,
        @app_entitlements, @copies_sold, @key_entitlements, @addon_entitlements,
        @total_revenue, @total_entitlements,
        @ts_total_revenue, @ts_entitlement_grants, @ts_addon_revenue, @ts_addon_entitlements,
        @addon_items, @ts_refunds,
        @ts_app_sales_revenue, @ts_copies_sold, @ts_refunds_by_reason,
        @kpis, @run_id
      )
      ON CONFLICT(product_id, snapshot_date, period_days) DO UPDATE SET
        gross_revenue=excluded.gross_revenue,
        net_revenue=excluded.net_revenue,
        app_sales_revenue=excluded.app_sales_revenue,
        addon_revenue=excluded.addon_revenue,
        app_refunds=excluded.app_refunds,
        addon_refunds=excluded.addon_refunds,
        total_refunds=excluded.total_refunds,
        app_entitlements=excluded.app_entitlements,
        copies_sold=excluded.copies_sold,
        key_entitlements=excluded.key_entitlements,
        addon_entitlements=excluded.addon_entitlements,
        total_revenue=excluded.total_revenue,
        total_entitlements=excluded.total_entitlements,
        ts_total_revenue=excluded.ts_total_revenue,
        ts_entitlement_grants=excluded.ts_entitlement_grants,
        ts_addon_revenue=excluded.ts_addon_revenue,
        ts_addon_entitlements=excluded.ts_addon_entitlements,
        addon_items=excluded.addon_items,
        ts_refunds=excluded.ts_refunds,
        ts_app_sales_revenue=excluded.ts_app_sales_revenue,
        ts_copies_sold=excluded.ts_copies_sold,
        ts_refunds_by_reason=excluded.ts_refunds_by_reason,
        kpis=COALESCE(NULLIF(excluded.kpis, '[]'), panel_revenue.kpis),
        run_id=excluded.run_id
    `).run(data);
    projectRevenueToRaw(input);
  },
};
