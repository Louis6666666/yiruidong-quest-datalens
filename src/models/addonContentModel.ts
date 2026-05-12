import { getDb } from '@config/database';
import type { PanelAddonContent, PanelAddonContentInput } from '../types/panels';

function serialize(input: Partial<PanelAddonContentInput>): Record<string, any> {
  return {
    ...input,
    // Scalar columns default to null for monthly mode (CSVs skipped).
    // better-sqlite3 named params reject `undefined`.
    total_revenue: input.total_revenue ?? null,
    total_entitlements: input.total_entitlements ?? null,
    first_time_entitlements: input.first_time_entitlements ?? null,
    total_bundles: input.total_bundles ?? null,
    arpu: input.arpu ?? null,
    arppu: input.arppu ?? null,
    ts_entitlements: input.ts_entitlements ? JSON.stringify(input.ts_entitlements) : null,
    ts_bundles: input.ts_bundles ? JSON.stringify(input.ts_bundles) : null,
    ts_first_time_vs_recurring: input.ts_first_time_vs_recurring ? JSON.stringify(input.ts_first_time_vs_recurring) : null,
    ts_arpu: input.ts_arpu ? JSON.stringify(input.ts_arpu) : null,
    ts_arppu: input.ts_arppu ? JSON.stringify(input.ts_arppu) : null,
    entitlement_sources: input.entitlement_sources ? JSON.stringify(input.entitlement_sources) : null,
    addon_items: input.addon_items ? JSON.stringify(input.addon_items) : null,
    kpis: input.kpis ? JSON.stringify(input.kpis) : null,
  };
}

function deserialize(row: any): PanelAddonContent {
  return {
    ...row,
    ts_entitlements: row.ts_entitlements ? JSON.parse(row.ts_entitlements) : undefined,
    ts_bundles: row.ts_bundles ? JSON.parse(row.ts_bundles) : undefined,
    ts_first_time_vs_recurring: row.ts_first_time_vs_recurring ? JSON.parse(row.ts_first_time_vs_recurring) : undefined,
    ts_arpu: row.ts_arpu ? JSON.parse(row.ts_arpu) : undefined,
    ts_arppu: row.ts_arppu ? JSON.parse(row.ts_arppu) : undefined,
    entitlement_sources: row.entitlement_sources ? JSON.parse(row.entitlement_sources) : undefined,
    addon_items: row.addon_items ? JSON.parse(row.addon_items) : undefined,
    kpis: row.kpis ? JSON.parse(row.kpis) : undefined,
  };
}

export const AddonContentModel = {
  find(product_id: string, limit = 30): PanelAddonContent[] {
    const rows = getDb()
      .prepare('SELECT * FROM panel_addon_content WHERE product_id=? ORDER BY snapshot_date DESC LIMIT ?')
      .all(product_id, limit) as any[];
    return rows.map(deserialize);
  },

  findByDateRange(product_id: string, startDate: string, endDate: string): PanelAddonContent[] {
    const rows = getDb()
      .prepare('SELECT * FROM panel_addon_content WHERE product_id=? AND snapshot_date>=? AND snapshot_date<=? ORDER BY snapshot_date DESC')
      .all(product_id, startDate, endDate) as any[];
    return rows.map(deserialize);
  },

  findByDate(product_id: string, snapshot_date: string): PanelAddonContent | undefined {
    const row = getDb()
      .prepare('SELECT * FROM panel_addon_content WHERE product_id=? AND snapshot_date=?')
      .get(product_id, snapshot_date) as any;
    return row ? deserialize(row) : undefined;
  },

  upsert(input: PanelAddonContentInput): void {
    const data = serialize(input);
    getDb().prepare(`
      INSERT INTO panel_addon_content (
        product_id, snapshot_date, period_days,
        total_revenue, total_entitlements, first_time_entitlements, total_bundles,
        ts_entitlements, ts_bundles, ts_first_time_vs_recurring,
        arpu, arppu, ts_arpu, ts_arppu,
        entitlement_sources, addon_items, kpis, run_id
      ) VALUES (
        @product_id, @snapshot_date, @period_days,
        @total_revenue, @total_entitlements, @first_time_entitlements, @total_bundles,
        @ts_entitlements, @ts_bundles, @ts_first_time_vs_recurring,
        @arpu, @arppu, @ts_arpu, @ts_arppu,
        @entitlement_sources, @addon_items, @kpis, @run_id
      )
      ON CONFLICT(product_id, snapshot_date, period_days) DO UPDATE SET
        total_revenue=excluded.total_revenue,
        total_entitlements=excluded.total_entitlements,
        first_time_entitlements=excluded.first_time_entitlements,
        total_bundles=excluded.total_bundles,
        ts_entitlements=excluded.ts_entitlements,
        ts_bundles=excluded.ts_bundles,
        ts_first_time_vs_recurring=excluded.ts_first_time_vs_recurring,
        arpu=excluded.arpu, arppu=excluded.arppu,
        ts_arpu=excluded.ts_arpu, ts_arppu=excluded.ts_arppu,
        entitlement_sources=excluded.entitlement_sources,
        addon_items=excluded.addon_items,
        kpis=COALESCE(NULLIF(excluded.kpis, '[]'), panel_addon_content.kpis),
        run_id=excluded.run_id
    `).run(data);
  },
};
