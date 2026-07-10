import { getDb } from '@config/database';
import { projectFunnelToRaw } from '@services/rawMetricProjector';
import type { PanelFunnel, PanelFunnelInput } from '../types/panels';

function serialize(input: Partial<PanelFunnelInput>): Record<string, any> {
  return {
    ...input,
    // Scalar columns default to null for monthly mode where CSVs are skipped.
    // better-sqlite3 named params reject `undefined`.
    delay_days: input.delay_days ?? 3,
    reach: input.reach ?? null,
    clicks: input.clicks ?? null,
    conversions: input.conversions ?? null,
    wishlist_adds: input.wishlist_adds ?? null,
    reach_to_click_rate: input.reach_to_click_rate ?? null,
    click_to_conversion_rate: input.click_to_conversion_rate ?? null,
    reach_to_conversion_rate: input.reach_to_conversion_rate ?? null,
    active_wishlists: input.active_wishlists ?? null,
    wishlist_additions: input.wishlist_additions ?? null,
    wishlist_purchases: input.wishlist_purchases ?? null,
    wishlist_deletions: input.wishlist_deletions ?? null,
    surface_totals: input.surface_totals ? JSON.stringify(input.surface_totals) : null,
    surface_rates: input.surface_rates ? JSON.stringify(input.surface_rates) : null,
    ts_funnel: input.ts_funnel ? JSON.stringify(input.ts_funnel) : null,
    ts_conversion: input.ts_conversion ? JSON.stringify(input.ts_conversion) : null,
    ts_wishlist_90d: input.ts_wishlist_90d ? JSON.stringify(input.ts_wishlist_90d) : null,
    ts_wishlist: input.ts_wishlist ? JSON.stringify(input.ts_wishlist) : null,
  };
}

function deserialize(row: any): PanelFunnel {
  return {
    ...row,
    surface_totals: row.surface_totals ? JSON.parse(row.surface_totals) : undefined,
    surface_rates: row.surface_rates ? JSON.parse(row.surface_rates) : undefined,
    ts_funnel: row.ts_funnel ? JSON.parse(row.ts_funnel) : undefined,
    ts_conversion: row.ts_conversion ? JSON.parse(row.ts_conversion) : undefined,
    ts_wishlist_90d: row.ts_wishlist_90d ? JSON.parse(row.ts_wishlist_90d) : undefined,
    ts_wishlist: row.ts_wishlist ? JSON.parse(row.ts_wishlist) : undefined,
  };
}

export const FunnelModel = {
  find(product_id: string, limit = 30, attribution?: string): PanelFunnel[] {
    if (attribution) {
      const rows = getDb()
        .prepare(
          'SELECT * FROM panel_funnel WHERE product_id=? AND attribution=? ORDER BY snapshot_date DESC LIMIT ?',
        )
        .all(product_id, attribution, limit) as any[];
      return rows.map(deserialize);
    }
    const rows = getDb()
      .prepare(
        'SELECT * FROM panel_funnel WHERE product_id=? ORDER BY snapshot_date DESC LIMIT ?',
      )
      .all(product_id, limit) as any[];
    return rows.map(deserialize);
  },

  findByDateRange(product_id: string, startDate: string, endDate: string, attribution?: string): PanelFunnel[] {
    if (attribution) {
      const rows = getDb()
        .prepare(
          'SELECT * FROM panel_funnel WHERE product_id=? AND snapshot_date>=? AND snapshot_date<=? AND attribution=? ORDER BY snapshot_date DESC',
        )
        .all(product_id, startDate, endDate, attribution) as any[];
      return rows.map(deserialize);
    }
    const rows = getDb()
      .prepare(
        'SELECT * FROM panel_funnel WHERE product_id=? AND snapshot_date>=? AND snapshot_date<=? ORDER BY snapshot_date DESC',
      )
      .all(product_id, startDate, endDate) as any[];
    return rows.map(deserialize);
  },

  findByDate(product_id: string, snapshot_date: string, attribution?: string): PanelFunnel | undefined {
    if (attribution) {
      const row = getDb()
        .prepare('SELECT * FROM panel_funnel WHERE product_id=? AND snapshot_date=? AND attribution=?')
        .get(product_id, snapshot_date, attribution) as any;
      return row ? deserialize(row) : undefined;
    }
    const row = getDb()
      .prepare('SELECT * FROM panel_funnel WHERE product_id=? AND snapshot_date=?')
      .get(product_id, snapshot_date) as any;
    return row ? deserialize(row) : undefined;
  },

  upsert(input: PanelFunnelInput): void {
    const data = serialize(input);
    getDb()
      .prepare(`
        INSERT INTO panel_funnel (
          product_id, snapshot_date, period_days, attribution, delay_days,
          reach, clicks, conversions, wishlist_adds,
          reach_to_click_rate, click_to_conversion_rate, reach_to_conversion_rate,
          active_wishlists, wishlist_additions, wishlist_purchases, wishlist_deletions,
          surface_totals, surface_rates,
          ts_funnel, ts_conversion, ts_wishlist_90d, ts_wishlist, run_id
        ) VALUES (
          @product_id, @snapshot_date, @period_days, @attribution, @delay_days,
          @reach, @clicks, @conversions, @wishlist_adds,
          @reach_to_click_rate, @click_to_conversion_rate, @reach_to_conversion_rate,
          @active_wishlists, @wishlist_additions, @wishlist_purchases, @wishlist_deletions,
          @surface_totals, @surface_rates,
          @ts_funnel, @ts_conversion, @ts_wishlist_90d, @ts_wishlist, @run_id
        )
        ON CONFLICT(product_id, snapshot_date, period_days, attribution) DO UPDATE SET
          reach=excluded.reach, clicks=excluded.clicks, conversions=excluded.conversions,
          wishlist_adds=excluded.wishlist_adds,
          reach_to_click_rate=excluded.reach_to_click_rate,
          click_to_conversion_rate=excluded.click_to_conversion_rate,
          reach_to_conversion_rate=excluded.reach_to_conversion_rate,
          active_wishlists=excluded.active_wishlists,
          wishlist_additions=excluded.wishlist_additions,
          wishlist_purchases=excluded.wishlist_purchases,
          wishlist_deletions=excluded.wishlist_deletions,
          surface_totals=excluded.surface_totals,
          surface_rates=excluded.surface_rates,
          ts_funnel=excluded.ts_funnel,
          ts_conversion=excluded.ts_conversion,
          ts_wishlist_90d=excluded.ts_wishlist_90d,
          ts_wishlist=excluded.ts_wishlist,
          run_id=excluded.run_id
      `)
      .run(data);
    projectFunnelToRaw(input);
  },
};
