import { getDb } from '@config/database';
import { projectEngagementToRaw } from '@services/rawMetricProjector';
import type { PanelEngagement, PanelEngagementInput } from '../types/panels';

function serialize(input: Partial<PanelEngagementInput>): Record<string, any> {
  return {
    ...input,
    // Scalar columns default to null for monthly mode (CSVs skipped).
    // better-sqlite3 named params reject `undefined`.
    active_users: input.active_users ?? null,
    new_users: input.new_users ?? null,
    retained_7d: input.retained_7d ?? null,
    retained_30d: input.retained_30d ?? null,
    resurrected_7d: input.resurrected_7d ?? null,
    resurrected_30d: input.resurrected_30d ?? null,
    avg_time_per_user_minutes: input.avg_time_per_user_minutes ?? null,
    avg_time_per_session_minutes: input.avg_time_per_session_minutes ?? null,
    ts_active_users: input.ts_active_users ? JSON.stringify(input.ts_active_users) : null,
    ts_growth: input.ts_growth ? JSON.stringify(input.ts_growth) : null,
    ts_time_spent: input.ts_time_spent ? JSON.stringify(input.ts_time_spent) : null,
    retention_weekly_7d: input.retention_weekly_7d ? JSON.stringify(input.retention_weekly_7d) : null,
    retention_weekly_30d: input.retention_weekly_30d ? JSON.stringify(input.retention_weekly_30d) : null,
    retention_monthly_7d: input.retention_monthly_7d ? JSON.stringify(input.retention_monthly_7d) : null,
    retention_monthly_30d: input.retention_monthly_30d ? JSON.stringify(input.retention_monthly_30d) : null,
    kpis: input.kpis ? JSON.stringify(input.kpis) : null,
  };
}

function deserialize(row: any): PanelEngagement {
  return {
    ...row,
    ts_active_users: row.ts_active_users ? JSON.parse(row.ts_active_users) : undefined,
    ts_growth: row.ts_growth ? JSON.parse(row.ts_growth) : undefined,
    ts_time_spent: row.ts_time_spent ? JSON.parse(row.ts_time_spent) : undefined,
    retention_weekly_7d: row.retention_weekly_7d ? JSON.parse(row.retention_weekly_7d) : undefined,
    retention_weekly_30d: row.retention_weekly_30d ? JSON.parse(row.retention_weekly_30d) : undefined,
    retention_monthly_7d: row.retention_monthly_7d ? JSON.parse(row.retention_monthly_7d) : undefined,
    retention_monthly_30d: row.retention_monthly_30d ? JSON.parse(row.retention_monthly_30d) : undefined,
    kpis: row.kpis ? JSON.parse(row.kpis) : undefined,
  };
}

export const EngagementModel = {
  find(product_id: string, limit = 30): PanelEngagement[] {
    const rows = getDb()
      .prepare('SELECT * FROM panel_engagement WHERE product_id=? ORDER BY snapshot_date DESC LIMIT ?')
      .all(product_id, limit) as any[];
    return rows.map(deserialize);
  },

  findByDateRange(product_id: string, startDate: string, endDate: string): PanelEngagement[] {
    const rows = getDb()
      .prepare('SELECT * FROM panel_engagement WHERE product_id=? AND snapshot_date>=? AND snapshot_date<=? ORDER BY snapshot_date DESC')
      .all(product_id, startDate, endDate) as any[];
    return rows.map(deserialize);
  },

  findByDate(product_id: string, snapshot_date: string): PanelEngagement | undefined {
    const row = getDb()
      .prepare('SELECT * FROM panel_engagement WHERE product_id=? AND snapshot_date=?')
      .get(product_id, snapshot_date) as any;
    return row ? deserialize(row) : undefined;
  },

  upsert(input: PanelEngagementInput): void {
    const data = serialize(input);
    getDb().prepare(`
      INSERT INTO panel_engagement (
        product_id, snapshot_date, period_days,
        active_users, new_users, retained_7d, retained_30d, resurrected_7d, resurrected_30d,
        avg_time_per_user_minutes, avg_time_per_session_minutes,
        ts_active_users, ts_growth, ts_time_spent,
        retention_weekly_7d, retention_weekly_30d, retention_monthly_7d, retention_monthly_30d,
        kpis, run_id
      ) VALUES (
        @product_id, @snapshot_date, @period_days,
        @active_users, @new_users, @retained_7d, @retained_30d, @resurrected_7d, @resurrected_30d,
        @avg_time_per_user_minutes, @avg_time_per_session_minutes,
        @ts_active_users, @ts_growth, @ts_time_spent,
        @retention_weekly_7d, @retention_weekly_30d, @retention_monthly_7d, @retention_monthly_30d,
        @kpis, @run_id
      )
      ON CONFLICT(product_id, snapshot_date, period_days) DO UPDATE SET
        active_users=excluded.active_users,
        new_users=excluded.new_users,
        retained_7d=excluded.retained_7d,
        retained_30d=excluded.retained_30d,
        resurrected_7d=excluded.resurrected_7d,
        resurrected_30d=excluded.resurrected_30d,
        avg_time_per_user_minutes=excluded.avg_time_per_user_minutes,
        avg_time_per_session_minutes=excluded.avg_time_per_session_minutes,
        ts_active_users=excluded.ts_active_users,
        ts_growth=excluded.ts_growth,
        ts_time_spent=excluded.ts_time_spent,
        retention_weekly_7d=excluded.retention_weekly_7d,
        retention_weekly_30d=excluded.retention_weekly_30d,
        retention_monthly_7d=excluded.retention_monthly_7d,
        retention_monthly_30d=excluded.retention_monthly_30d,
        kpis=COALESCE(NULLIF(excluded.kpis, '[]'), panel_engagement.kpis),
        run_id=excluded.run_id
    `).run(data);
    projectEngagementToRaw(input);
  },
};
