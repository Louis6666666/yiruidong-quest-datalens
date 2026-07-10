import { getDb } from '@config/database';
import { ProductModel } from '@models/productModel';

type AuditStatus = 'ok' | 'diff' | 'missing_monthly' | 'missing_weekly';

interface AuditIssue {
  productId: string;
  productName: string;
  panel: string;
  month: string;
  metric: string;
  monthlyValue: number | null;
  recomputedValue: number | null;
  diff: number | null;
  status: AuditStatus;
  attribution?: string;
}

interface AuditSummary {
  products: number;
  months: number;
  checks: number;
  ok: number;
  diff: number;
  missingMonthly: number;
  missingWeekly: number;
  cutoffDate: string;
}

export interface MissingMonthlyBaselineUnit {
  productId: string;
  productName: string;
  panel: 'revenue' | 'addon_content' | 'funnel';
  month: string;
  startDate: string;
  endDate: string;
  attribution?: 'event surface' | 'last-touch surface';
  missingMetrics: string[];
}

const MONEY_TOLERANCE = 0.05;
const COUNT_TOLERANCE = 0.5;

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(d: Date, days: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + days);
  return out;
}

function monthEnd(month: string): string {
  const [year, mon] = month.split('-').map(Number);
  return isoDate(new Date(Date.UTC(year, mon, 0)));
}

function monthStart(month: string): string {
  return `${month}-01`;
}

function monthFromDate(date: string): string {
  return date.slice(0, 7);
}

function safeJson<T>(raw: unknown): T | null {
  if (!raw || typeof raw !== 'string') return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

function inMonth(date: unknown, month: string): boolean {
  return typeof date === 'string' && date.slice(0, 7) === month;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function isPresent(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isMoneyMetric(metric: string): boolean {
  return metric.includes('revenue') || metric.includes('refund');
}

function compareIssue(base: Omit<AuditIssue, 'diff' | 'status'>): AuditIssue {
  const { monthlyValue, recomputedValue, metric } = base;
  if (monthlyValue == null) return { ...base, diff: null, status: 'missing_monthly' };
  if (recomputedValue == null) return { ...base, diff: null, status: 'missing_weekly' };
  const diff = recomputedValue - monthlyValue;
  const tolerance = isMoneyMetric(metric) ? MONEY_TOLERANCE : COUNT_TOLERANCE;
  return { ...base, diff, status: Math.abs(diff) <= tolerance ? 'ok' : 'diff' };
}

function pushMetric(
  issues: AuditIssue[],
  base: Omit<AuditIssue, 'metric' | 'monthlyValue' | 'recomputedValue' | 'diff' | 'status'>,
  metric: string,
  monthlyValue: unknown,
  recomputedValue: unknown,
): void {
  const hasMonthly = isPresent(monthlyValue);
  const hasRecomputed = isPresent(recomputedValue);
  issues.push(compareIssue({
    ...base,
    metric,
    monthlyValue: hasMonthly ? monthlyValue : null,
    recomputedValue: hasRecomputed ? recomputedValue : null,
  }));
}

function distinctEligibleMonths(cutoffDate: string): string[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT DISTINCT month FROM (
      SELECT substr(snapshot_date, 1, 7) AS month FROM panel_revenue WHERE period_days = 7
      UNION
      SELECT substr(snapshot_date, 1, 7) AS month FROM panel_funnel WHERE period_days = 7
      UNION
      SELECT substr(snapshot_date, 1, 7) AS month FROM panel_addon_content WHERE period_days = 7
    )
    WHERE date(month || '-01', '+1 month', '-1 day') <= date(?)
    ORDER BY month DESC
  `).all(cutoffDate) as Array<{ month: string }>;
  return rows.map(r => r.month);
}

function aggregateRevenue(productId: string, month: string): Record<string, number> | null {
  const rows = getDb().prepare(`
    SELECT ts_total_revenue, ts_entitlement_grants, ts_addon_revenue, ts_addon_entitlements, ts_copies_sold
    FROM panel_revenue
    WHERE product_id = ? AND period_days = 7
      AND snapshot_date >= ? AND snapshot_date <= ?
  `).all(productId, monthStart(month), monthEnd(month)) as Array<Record<string, string | null>>;
  if (!rows.length) return null;

  const out = {
    total_revenue: 0,
    net_revenue: 0,
    app_sales_revenue: 0,
    addon_revenue: 0,
    total_refunds: 0,
    app_refunds: 0,
    addon_refunds: 0,
    copies_sold: 0,
    app_entitlements: 0,
    addon_entitlements: 0,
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
        const isRefund = pt.type === 'refunds';
        if (isRefund) {
          out.total_refunds += value;
          if (component === 'addon') out.addon_refunds += value;
          else out.app_refunds += value;
        } else {
          out.total_revenue += value;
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
        if (String(pt.grant_reason ?? '').toLowerCase() === 'copies sold') out.copies_sold += count;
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
  out.net_revenue = out.total_revenue - out.total_refunds;
  return saw ? out : null;
}

function aggregateFunnel(productId: string, month: string, attribution: string): Record<string, number> | null {
  const rows = getDb().prepare(`
    SELECT ts_funnel
    FROM panel_funnel
    WHERE product_id = ? AND period_days = 7 AND attribution = ?
      AND snapshot_date >= ? AND snapshot_date <= ?
  `).all(productId, attribution, monthStart(month), monthEnd(month)) as Array<{ ts_funnel: string | null }>;
  if (!rows.length) return null;

  const out = { clicks: 0, conversions: 0, wishlist_adds: 0 };
  let saw = false;
  for (const row of rows) {
    const ts = safeJson<Array<Record<string, unknown>>>(row.ts_funnel);
    if (!Array.isArray(ts)) continue;
    for (const pt of ts) {
      if (!inMonth(pt.date, month)) continue;
      saw = true;
      out.clicks += num(pt.clicks);
      out.conversions += num(pt.conversions);
      out.wishlist_adds += num(pt.wishlist_adds);
    }
  }
  return saw ? out : null;
}

function aggregateAddon(productId: string, month: string): Record<string, number> | null {
  const rows = getDb().prepare(`
    SELECT ts_entitlements, ts_bundles, ts_first_time_vs_recurring
    FROM panel_addon_content
    WHERE product_id = ? AND period_days = 7
      AND snapshot_date >= ? AND snapshot_date <= ?
  `).all(productId, monthStart(month), monthEnd(month)) as Array<Record<string, string | null>>;
  if (!rows.length) return null;

  const out = { total_entitlements: 0, total_bundles: 0, first_time_entitlements: 0 };
  let saw = false;
  for (const row of rows) {
    const entRows = safeJson<Array<Record<string, unknown>>>(row.ts_entitlements);
    if (Array.isArray(entRows)) {
      for (const pt of entRows) {
        if (!inMonth(pt.date, month)) continue;
        saw = true;
        out.total_entitlements += num(pt.value);
      }
    }
    const bundleRows = safeJson<Array<Record<string, unknown>>>(row.ts_bundles);
    if (Array.isArray(bundleRows)) {
      for (const pt of bundleRows) {
        if (!inMonth(pt.date, month)) continue;
        saw = true;
        out.total_bundles += num(pt.value);
      }
    }
    const ftRows = safeJson<Array<Record<string, unknown>>>(row.ts_first_time_vs_recurring);
    if (Array.isArray(ftRows)) {
      for (const pt of ftRows) {
        if (!inMonth(pt.date, month)) continue;
        saw = true;
        out.first_time_entitlements += num(pt.first_time);
      }
    }
  }
  return saw ? out : null;
}

function monthlyRows(productId: string, month: string): {
  revenue?: Record<string, unknown>;
  addon?: Record<string, unknown>;
  funnels: Array<Record<string, unknown>>;
} {
  const end = monthEnd(month);
  const db = getDb();
  return {
    revenue: db.prepare(`
      SELECT * FROM panel_revenue
      WHERE product_id = ? AND period_days BETWEEN 28 AND 31 AND snapshot_date = ?
      LIMIT 1
    `).get(productId, end) as Record<string, unknown> | undefined,
    addon: db.prepare(`
      SELECT * FROM panel_addon_content
      WHERE product_id = ? AND period_days BETWEEN 28 AND 31 AND snapshot_date = ?
      LIMIT 1
    `).get(productId, end) as Record<string, unknown> | undefined,
    funnels: db.prepare(`
      SELECT * FROM panel_funnel
      WHERE product_id = ? AND period_days BETWEEN 28 AND 31 AND snapshot_date = ?
        AND attribution IN ('last-touch surface', 'event surface')
    `).all(productId, end) as Array<Record<string, unknown>>,
  };
}

export function runMonthlyAdditiveAudit(options: { cutoffDays?: number; maxIssues?: number } = {}): {
  summary: AuditSummary;
  issues: AuditIssue[];
} {
  const cutoffDays = Math.max(1, Math.min(options.cutoffDays ?? 28, 365));
  const maxIssues = Math.max(1, Math.min(options.maxIssues ?? 500, 5000));
  const cutoffDate = isoDate(addDays(new Date(), -cutoffDays));
  const products = ProductModel.findAll();
  const months = distinctEligibleMonths(cutoffDate);
  const issues: AuditIssue[] = [];

  for (const product of products) {
    for (const month of months) {
      const monthly = monthlyRows(product.id, month);
      const base = { productId: product.id, productName: product.name, month };

      const revenueAgg = aggregateRevenue(product.id, month);
      const revenueMetrics = [
        'total_revenue', 'net_revenue', 'app_sales_revenue', 'addon_revenue',
        'total_refunds', 'app_refunds', 'addon_refunds', 'copies_sold',
        'app_entitlements', 'addon_entitlements',
      ];
      for (const metric of revenueMetrics) {
        pushMetric(issues, { ...base, panel: 'revenue' }, metric, monthly.revenue?.[metric], revenueAgg?.[metric]);
      }

      const addonAgg = aggregateAddon(product.id, month);
      for (const metric of ['total_entitlements', 'first_time_entitlements', 'total_bundles']) {
        pushMetric(issues, { ...base, panel: 'addon_content' }, metric, monthly.addon?.[metric], addonAgg?.[metric]);
      }

      for (const funnelMonthly of monthly.funnels) {
        const attribution = String(funnelMonthly.attribution || '');
        const funnelAgg = aggregateFunnel(product.id, month, attribution);
        for (const metric of ['clicks', 'conversions', 'wishlist_adds']) {
          pushMetric(issues, { ...base, panel: 'funnel', attribution }, metric, funnelMonthly[metric], funnelAgg?.[metric]);
        }
      }
    }
  }

  const filtered = issues.filter(i => i.status !== 'ok');
  const summary: AuditSummary = {
    products: products.length,
    months: months.length,
    checks: issues.length,
    ok: issues.filter(i => i.status === 'ok').length,
    diff: issues.filter(i => i.status === 'diff').length,
    missingMonthly: issues.filter(i => i.status === 'missing_monthly').length,
    missingWeekly: issues.filter(i => i.status === 'missing_weekly').length,
    cutoffDate,
  };

  filtered.sort((a, b) =>
    a.status.localeCompare(b.status) ||
    b.month.localeCompare(a.month) ||
    a.productName.localeCompare(b.productName) ||
    a.panel.localeCompare(b.panel) ||
    a.metric.localeCompare(b.metric),
  );

  return { summary, issues: filtered.slice(0, maxIssues) };
}

export function planMissingMonthlyBaselines(options: { cutoffDays?: number; maxUnits?: number } = {}): MissingMonthlyBaselineUnit[] {
  const cutoffDays = Math.max(1, Math.min(options.cutoffDays ?? 28, 365));
  const maxUnits = Math.max(1, Math.min(options.maxUnits ?? 12, 100));
  const { issues } = runMonthlyAdditiveAudit({ cutoffDays, maxIssues: 5000 });
  const byUnit = new Map<string, MissingMonthlyBaselineUnit>();

  for (const issue of issues) {
    if (issue.status !== 'missing_monthly') continue;
    if (!['revenue', 'addon_content', 'funnel'].includes(issue.panel)) continue;

    // Current monthly funnel scraper intentionally skips last-touch surface;
    // only plan the attribution that can actually be collected.
    if (issue.panel === 'funnel' && issue.attribution !== 'event surface') continue;

    const attribution = issue.panel === 'funnel'
      ? (issue.attribution as 'event surface')
      : undefined;
    const key = [issue.productId, issue.month, issue.panel, attribution ?? ''].join('|');
    const existing = byUnit.get(key);
    if (existing) {
      if (!existing.missingMetrics.includes(issue.metric)) existing.missingMetrics.push(issue.metric);
      continue;
    }
    byUnit.set(key, {
      productId: issue.productId,
      productName: issue.productName,
      panel: issue.panel as MissingMonthlyBaselineUnit['panel'],
      month: issue.month,
      startDate: monthStart(issue.month),
      endDate: monthEnd(issue.month),
      attribution,
      missingMetrics: [issue.metric],
    });
  }

  return [...byUnit.values()]
    .sort((a, b) =>
      b.month.localeCompare(a.month) ||
      a.productName.localeCompare(b.productName) ||
      a.panel.localeCompare(b.panel),
    )
    .slice(0, maxUnits);
}
