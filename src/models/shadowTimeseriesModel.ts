import { getDb } from '@config/database';

export interface ShadowRow {
  product_id: string;
  date: string;
  period: 'day' | 'week' | 'month';
  panel: string;
  attribution?: string;
  metrics: Record<string, number | null>;
  source_snapshot?: string;
}

export interface ShadowQueryResult {
  date: string;
  period: string;
  attribution: string;
  metrics: Record<string, number | null>;
}

function safeMetrics(raw: string): Record<string, number | null> {
  try { return JSON.parse(raw) ?? {}; } catch { return {}; }
}

export const ShadowTimeseriesModel = {
  upsert(rows: ShadowRow[]): void {
    if (!rows.length) return;
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO shadow_timeseries
        (product_id, date, period, panel, attribution, metrics, source_snapshot, promoted_at)
      VALUES (@product_id, @date, @period, @panel, @attribution, @metrics, @source_snapshot, datetime('now'))
      ON CONFLICT(product_id, date, period, panel, attribution) DO UPDATE SET
        metrics        = excluded.metrics,
        source_snapshot= excluded.source_snapshot,
        promoted_at    = excluded.promoted_at
    `);
    const tx = db.transaction((rs: ShadowRow[]) => {
      for (const r of rs) {
        stmt.run({
          product_id:      r.product_id,
          date:            r.date,
          period:          r.period,
          panel:           r.panel,
          attribution:     r.attribution ?? '',
          metrics:         JSON.stringify(r.metrics),
          source_snapshot: r.source_snapshot ?? null,
        });
      }
    });
    tx(rows);
  },

  query(
    productId: string,
    panel: string,
    period: string,
    startDate: string,
    endDate: string,
    attribution?: string,
  ): ShadowQueryResult[] {
    const db = getDb();
    const attrFilter = attribution !== undefined
      ? 'AND attribution = @attribution'
      : '';
    const rows = db.prepare(`
      SELECT date, period, attribution, metrics
      FROM shadow_timeseries
      WHERE product_id = @product_id
        AND panel      = @panel
        AND period     = @period
        AND date BETWEEN @startDate AND @endDate
        ${attrFilter}
      ORDER BY date ASC
    `).all({ product_id: productId, panel, period, startDate, endDate, attribution: attribution ?? '' }) as
      Array<{ date: string; period: string; attribution: string; metrics: string }>;

    return rows.map(r => ({
      date:        r.date,
      period:      r.period,
      attribution: r.attribution,
      metrics:     safeMetrics(r.metrics),
    }));
  },

  /** Return the earliest and latest promoted date for a product+panel+period. */
  dateRange(
    productId: string,
    panel: string,
    period: string,
  ): { min: string | null; max: string | null } {
    const db = getDb();
    const row = db.prepare(`
      SELECT MIN(date) AS min, MAX(date) AS max
      FROM shadow_timeseries
      WHERE product_id = ? AND panel = ? AND period = ?
    `).get(productId, panel, period) as { min: string | null; max: string | null };
    return row ?? { min: null, max: null };
  },

  /** How many rows exist for (productId, panel). */
  count(productId: string, panel: string): number {
    const db = getDb();
    const row = db.prepare(
      'SELECT COUNT(*) AS cnt FROM shadow_timeseries WHERE product_id=? AND panel=?'
    ).get(productId, panel) as { cnt: number };
    return row?.cnt ?? 0;
  },
};
