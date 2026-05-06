/**
 * Backend panel data aggregator.
 * Merges multiple weekly snapshots into a single aggregated result.
 * Ported from frontend mergeSnapshots() logic.
 */

const SUM_KEYS = [
  'reach', 'clicks', 'conversions', 'wishlist_adds',
  'total_revenue', 'addon_revenue', 'total_entitlements', 'first_time_entitlements', 'total_bundles',
  'total_refunds', 'app_sales_revenue',
  'active_users', 'new_users', 'retained_7d', 'retained_30d', 'resurrected_7d', 'resurrected_30d',
  'period_addon_revenue', 'period_installs', 'period_active_users',
  'wishlist_additions', 'wishlist_purchases', 'wishlist_deletions',
];

const AVG_KEYS = [
  'avg_time_per_user_minutes', 'avg_time_per_session_minutes',
  'avg_time_spent_minutes',
  'arpu', 'arppu',
];

const ARRAY_MERGE_KEYS = ['surface_totals', 'addon_items', 'entitlement_sources'];

const RATING_COUNT_KEYS = ['rating_5_count', 'rating_4_count', 'rating_3_count', 'rating_2_count', 'rating_1_count'];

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

  const merged: any = { ...latest };

  // ── Time series: concat & dedup ──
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

  // ── Scalar sums ──
  for (const key of SUM_KEYS) {
    // Check if ANY snapshot has a value, not just the latest
    const hasValue = weeks.some(w => w[key] != null);
    if (!hasValue) continue;
    merged[key] = weeks.reduce((sum, w) => sum + (w[key] || 0), 0);
  }

  // ── Scalar averages ──
  for (const key of AVG_KEYS) {
    const vals = weeks.map(w => w[key]).filter((v): v is number => v != null);
    if (!vals.length) continue;
    merged[key] = vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  // ── Funnel rates from summed counts ──
  if (merged.reach && merged.clicks) merged.reach_to_click_rate = merged.clicks / merged.reach;
  if (merged.clicks && merged.conversions) merged.click_to_conversion_rate = merged.conversions / merged.clicks;
  if (merged.reach && merged.conversions) merged.reach_to_conversion_rate = merged.conversions / merged.reach;

  // ── Array-of-objects aggregation (surface_totals, addon_items, entitlement_sources) ──
  for (const key of ARRAY_MERGE_KEYS) {
    if (!Array.isArray(latest[key])) continue;
    if (weeks.length === 1) {
      merged[key] = latest[key];
    } else {
      merged[key] = aggregateArrayItems(weeks, key);
    }
  }

  // surface_rates: recalculate from aggregated surface_totals
  if (Array.isArray(merged.surface_totals)) {
    merged.surface_rates = merged.surface_totals.map((s: any) => ({
      surface: s.surface,
      reach_to_click: s.reach ? s.clicks / s.reach : 0,
      click_to_conversion: s.clicks ? s.conversions / s.clicks : 0,
    }));
  }

  // ── Wishlist: active_wishlists uses latest, not sum ──
  if (latest.active_wishlists != null) {
    merged.active_wishlists = latest.active_wishlists;
  }

  // ── Ratings: sum counts, recalculate percentages & avg ──
  const summedCounts: Record<string, number> = {};
  let totalRatingCount = 0;
  for (const key of RATING_COUNT_KEYS) {
    const sum = weeks.reduce((s, w) => s + (w[key] || 0), 0);
    summedCounts[key] = sum;
    merged[key] = sum;
    totalRatingCount += sum;
  }
  merged.rating_count = totalRatingCount;
  if (totalRatingCount > 0) {
    merged.rating_5 = +(summedCounts.rating_5_count / totalRatingCount * 100).toFixed(1);
    merged.rating_4 = +(summedCounts.rating_4_count / totalRatingCount * 100).toFixed(1);
    merged.rating_3 = +(summedCounts.rating_3_count / totalRatingCount * 100).toFixed(1);
    merged.rating_2 = +(summedCounts.rating_2_count / totalRatingCount * 100).toFixed(1);
    merged.rating_1 = +(summedCounts.rating_1_count / totalRatingCount * 100).toFixed(1);
    merged.rating_avg = +(
      (summedCounts.rating_5_count * 5 + summedCounts.rating_4_count * 4 +
       summedCounts.rating_3_count * 3 + summedCounts.rating_2_count * 2 +
       summedCounts.rating_1_count * 1) / totalRatingCount
    ).toFixed(1);
  }

  // ── KPIs ──
  merged.kpis = aggregateKpis(weeks);

  merged._weekCount = weeks.length;
  merged._startDate = weeks[0]?.snapshot_date;
  merged._endDate = latest.snapshot_date;

  return merged;
}

function aggregateArrayItems(weeks: any[], key: string): any[] {
  const nameKey = key === 'surface_totals' || key === 'surface_rates' ? 'surface'
    : key === 'addon_items' ? 'item' : 'source';
  const byName = new Map<string, any>();
  for (const week of weeks) {
    const arr = week[key];
    if (!Array.isArray(arr)) continue;
    for (const row of arr) {
      const name = row[nameKey];
      if (!name) continue;
      if (!byName.has(name)) { byName.set(name, { ...row }); continue; }
      const existing = byName.get(name)!;
      for (const [k, v] of Object.entries(row)) {
        if (typeof v === 'number') existing[k] = (existing[k] || 0) + v;
      }
    }
  }
  return [...byName.values()];
}

function aggregateKpis(weeks: any[]): any[] | undefined {
  const withKpis = weeks.filter(w => w.kpis && w.kpis.length);
  if (!withKpis.length) return undefined;
  if (withKpis.length === 1) return withKpis[0].kpis;

  const AVG_LABELS = ['arpu', 'arppu', 'avg_time'];
  const LATEST_LABELS = ['active_users'];

  const getAggMode = (label: string) => {
    const l = label.toLowerCase();
    if (LATEST_LABELS.some(p => l.includes(p))) return 'latest';
    if (AVG_LABELS.some(p => l.includes(p))) return 'avg';
    return 'sum';
  };

  const byLabel = new Map<string, any[]>();
  for (const week of withKpis) {
    for (const kpi of week.kpis) {
      if (!byLabel.has(kpi.label)) byLabel.set(kpi.label, []);
      byLabel.get(kpi.label)!.push(kpi);
    }
  }

  const result: any[] = [];
  for (const [label, entries] of byLabel) {
    const mode = getAggMode(label);
    const numerics = entries.map((e: any) => e.numeric).filter((n: any) => n != null);
    const latest = entries[entries.length - 1];

    if (!numerics.length) {
      result.push({ ...latest });
      continue;
    }

    let aggValue: number;
    if (mode === 'latest') aggValue = numerics[numerics.length - 1];
    else if (mode === 'avg') aggValue = numerics.reduce((a: number, b: number) => a + b, 0) / numerics.length;
    else aggValue = numerics.reduce((a: number, b: number) => a + b, 0);

    const origValue: string = latest.value;
    let displayValue: string;
    if (origValue.includes('$')) {
      const suffix = origValue.replace(/^\$[\d,.]+\s*/, '');
      displayValue = '$' + aggValue.toLocaleString('en-US', {
        minimumFractionDigits: aggValue % 1 ? 2 : 0, maximumFractionDigits: 2,
      }) + (suffix ? ' ' + suffix : '');
    } else if (/min(?:utes?)?/i.test(origValue)) {
      displayValue = aggValue.toFixed(2) + ' Minutes';
    } else {
      const suffix = origValue.replace(/^[\d,.]+\s*/, '');
      displayValue = Math.round(aggValue).toLocaleString('en-US') + (suffix ? ' ' + suffix : '');
    }

    result.push({ label, value: displayValue, numeric: aggValue });
  }
  return result;
}
