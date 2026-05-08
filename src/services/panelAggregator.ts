/**
 * Backend panel data merger.
 *
 * Per the user's "no aggregation in code" principle (2026-05-08):
 *   - CSV-derived daily series are concatenated across weeks (and filtered to
 *     the requested date range) — these feed daily-granularity charts.
 *   - Scalar weekly values and the kpis JSON come straight from the LATEST
 *     snapshot in the range. We do NOT sum / average across weeks: the only
 *     correct way to obtain an "aggregate over N weeks" KPI is to scrape Meta
 *     with that exact date range, since Meta itself returns the deduped
 *     weekly KPI strip directly. Summing weekly snapshots client-side
 *     produces wrong values for deduped metrics (active_users, retained_*,
 *     resurrected_*, arppu) because these values overlap across weeks.
 *
 * What this means for the existing single-product page when user picks a
 * multi-week range:
 *   - Time-series charts: show daily values across the range (correct).
 *   - KPI cards: show the LATEST WEEK's KPIs in the range, NOT a roll-up.
 *     `_endDate` makes it explicit which week the cards reflect.
 *
 * If a future feature needs a true N-week aggregate KPI, the right move is
 * to scrape Meta with that range, not to recompute it here. See the v2
 * "month-level KPI" backlog item.
 */

interface AggregateOptions {
  startDate?: string;
  endDate?: string;
}

export function aggregateSnapshots<T extends Record<string, any>>(
  snapshots: T[],
  options: AggregateOptions = {},
): (T & { _weekCount: number; _startDate: string; _endDate: string }) | null {
  if (!snapshots || !snapshots.length) return null;

  const sorted = [...snapshots].sort((a, b) => b.snapshot_date.localeCompare(a.snapshot_date));
  const weeks = [...sorted].reverse(); // oldest first
  const latest = sorted[0];

  // Latest snapshot supplies all scalar values + kpis JSON. No averaging,
  // no summing — those would silently produce wrong numbers for any metric
  // that isn't strictly additive (most of them).
  const merged: any = { ...latest };

  // Concat daily time-series across weeks, dedup by (date, type/grant_reason),
  // filter to options.startDate / options.endDate, then sort ascending.
  const tsKeys = Object.keys(latest).filter(k => {
    const v = latest[k];
    return Array.isArray(v) && v.length > 0 && v[0] && typeof v[0] === 'object' && 'date' in v[0];
  });

  for (const key of tsKeys) {
    const byKey = new Map<string, any>();
    for (const week of weeks) {
      const arr = week[key];
      if (!Array.isArray(arr)) continue;
      for (const row of arr) {
        if (!row.date) continue;
        const dateKey = String(row.date).slice(0, 10);
        if (options.startDate && dateKey < options.startDate) continue;
        if (options.endDate && dateKey > options.endDate) continue;
        const extra = row.type || row.grant_reason || row['Entitlement type'] || '';
        const mapKey = row.date + '||' + extra;
        byKey.set(mapKey, row);
      }
    }
    merged[key] = [...byKey.values()].sort((a: any, b: any) => a.date.localeCompare(b.date));
  }

  merged._weekCount = weeks.length;
  merged._startDate = weeks[0]?.snapshot_date;
  merged._endDate = latest.snapshot_date;

  return merged;
}
