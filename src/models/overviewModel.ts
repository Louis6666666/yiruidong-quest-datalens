import { getDb } from '@config/database';
import type { PanelOverview, PanelOverviewInput } from '../types/panels';

function serialize(input: Partial<PanelOverviewInput>): Record<string, any> {
  return {
    product_id: input.product_id,
    snapshot_date: input.snapshot_date,
    period_days: input.period_days ?? null,
    lifetime_addon_revenue: input.lifetime_addon_revenue ?? null,
    lifetime_installs: input.lifetime_installs ?? null,
    lifetime_active_users: input.lifetime_active_users ?? null,
    period_addon_revenue: input.period_addon_revenue ?? null,
    period_installs: input.period_installs ?? null,
    period_active_users: input.period_active_users ?? null,
    avg_time_spent_minutes: input.avg_time_spent_minutes ?? null,
    rating_avg: input.rating_avg ?? null,
    rating_count: input.rating_count ?? null,
    rating_5: input.rating_5 ?? null,
    rating_4: input.rating_4 ?? null,
    rating_3: input.rating_3 ?? null,
    rating_2: input.rating_2 ?? null,
    rating_1: input.rating_1 ?? null,
    rating_5_count: input.rating_5_count ?? null,
    rating_4_count: input.rating_4_count ?? null,
    rating_3_count: input.rating_3_count ?? null,
    rating_2_count: input.rating_2_count ?? null,
    rating_1_count: input.rating_1_count ?? null,
    top_countries: input.top_countries ? JSON.stringify(input.top_countries) : null,
    ts_addon_revenue: input.ts_addon_revenue ? JSON.stringify(input.ts_addon_revenue) : null,
    ts_installs: input.ts_installs ? JSON.stringify(input.ts_installs) : null,
    ts_active_users: input.ts_active_users ? JSON.stringify(input.ts_active_users) : null,
    ts_avg_time: input.ts_avg_time ? JSON.stringify(input.ts_avg_time) : null,
    lifetime_copies_sold: input.lifetime_copies_sold ?? null,
    lifetime_app_sales_revenue: input.lifetime_app_sales_revenue ?? null,
    ts_copies_sold: input.ts_copies_sold ? JSON.stringify(input.ts_copies_sold) : null,
    ts_app_sales_revenue: input.ts_app_sales_revenue ? JSON.stringify(input.ts_app_sales_revenue) : null,
    run_id: input.run_id ?? null,
  };
}

function deserialize(row: any): PanelOverview {
  return {
    ...row,
    ts_addon_revenue: row.ts_addon_revenue ? JSON.parse(row.ts_addon_revenue) : undefined,
    ts_installs: row.ts_installs ? JSON.parse(row.ts_installs) : undefined,
    ts_active_users: row.ts_active_users ? JSON.parse(row.ts_active_users) : undefined,
    ts_avg_time: row.ts_avg_time ? JSON.parse(row.ts_avg_time) : undefined,
    top_countries: row.top_countries ? JSON.parse(row.top_countries) : undefined,
    ts_copies_sold: row.ts_copies_sold ? JSON.parse(row.ts_copies_sold) : undefined,
    ts_app_sales_revenue: row.ts_app_sales_revenue ? JSON.parse(row.ts_app_sales_revenue) : undefined,
  };
}

export const OverviewModel = {
  find(product_id: string, limit = 30): PanelOverview[] {
    const rows = getDb()
      .prepare(
        'SELECT * FROM panel_overview WHERE product_id=? ORDER BY snapshot_date DESC LIMIT ?',
      )
      .all(product_id, limit) as any[];
    return rows.map(deserialize);
  },

  findByDateRange(product_id: string, startDate: string, endDate: string): PanelOverview[] {
    const rows = getDb()
      .prepare(
        'SELECT * FROM panel_overview WHERE product_id=? AND snapshot_date>=? AND snapshot_date<=? ORDER BY snapshot_date DESC',
      )
      .all(product_id, startDate, endDate) as any[];
    return rows.map(deserialize);
  },

  findByDate(product_id: string, snapshot_date: string): PanelOverview | undefined {
    const row = getDb()
      .prepare(
        'SELECT * FROM panel_overview WHERE product_id=? AND snapshot_date=?',
      )
      .get(product_id, snapshot_date) as any;
    return row ? deserialize(row) : undefined;
  },

  upsert(input: PanelOverviewInput): void {
    const data = serialize(input);
    getDb()
      .prepare(`
        INSERT INTO panel_overview (
          product_id, snapshot_date, period_days,
          lifetime_addon_revenue, lifetime_installs, lifetime_active_users,
          period_addon_revenue, period_installs, period_active_users,
          avg_time_spent_minutes,
          rating_avg, rating_count, rating_5, rating_4, rating_3, rating_2, rating_1,
          rating_5_count, rating_4_count, rating_3_count, rating_2_count, rating_1_count,
          top_countries,
          ts_addon_revenue, ts_installs, ts_active_users, ts_avg_time,
          lifetime_copies_sold, lifetime_app_sales_revenue, ts_copies_sold, ts_app_sales_revenue,
          run_id
        ) VALUES (
          @product_id, @snapshot_date, @period_days,
          @lifetime_addon_revenue, @lifetime_installs, @lifetime_active_users,
          @period_addon_revenue, @period_installs, @period_active_users,
          @avg_time_spent_minutes,
          @rating_avg, @rating_count, @rating_5, @rating_4, @rating_3, @rating_2, @rating_1,
          @rating_5_count, @rating_4_count, @rating_3_count, @rating_2_count, @rating_1_count,
          @top_countries,
          @ts_addon_revenue, @ts_installs, @ts_active_users, @ts_avg_time,
          @lifetime_copies_sold, @lifetime_app_sales_revenue, @ts_copies_sold, @ts_app_sales_revenue,
          @run_id
        )
        ON CONFLICT(product_id, snapshot_date, period_days) DO UPDATE SET
          lifetime_addon_revenue=excluded.lifetime_addon_revenue,
          lifetime_installs=excluded.lifetime_installs,
          lifetime_active_users=excluded.lifetime_active_users,
          period_addon_revenue=excluded.period_addon_revenue,
          period_installs=excluded.period_installs,
          period_active_users=excluded.period_active_users,
          avg_time_spent_minutes=excluded.avg_time_spent_minutes,
          rating_avg=excluded.rating_avg,
          rating_count=excluded.rating_count,
          rating_5=excluded.rating_5, rating_4=excluded.rating_4,
          rating_3=excluded.rating_3, rating_2=excluded.rating_2, rating_1=excluded.rating_1,
          rating_5_count=excluded.rating_5_count, rating_4_count=excluded.rating_4_count,
          rating_3_count=excluded.rating_3_count, rating_2_count=excluded.rating_2_count,
          rating_1_count=excluded.rating_1_count,
          top_countries=excluded.top_countries,
          ts_addon_revenue=excluded.ts_addon_revenue,
          ts_installs=excluded.ts_installs,
          ts_active_users=excluded.ts_active_users,
          ts_avg_time=excluded.ts_avg_time,
          lifetime_copies_sold=excluded.lifetime_copies_sold,
          lifetime_app_sales_revenue=excluded.lifetime_app_sales_revenue,
          ts_copies_sold=excluded.ts_copies_sold,
          ts_app_sales_revenue=excluded.ts_app_sales_revenue,
          run_id=excluded.run_id
      `)
      .run(data);
  },
};
