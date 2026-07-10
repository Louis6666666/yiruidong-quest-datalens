import { Router, type Request, type Response, type NextFunction } from 'express';
import { spawnSync } from 'node:child_process';
import { getDb } from '@config/database';
import { logger } from '@config/logger';
import { ProductModel } from '@models/productModel';
import { requireAuth, requireRole } from '../middleware/auth';
import type { Product } from '../types/panels';

const router = Router();
const ADMIN_DATABASE_OWNER_EMAIL = 'louisdong1231@gmail.com';

function requireAdminDatabaseOwner(req: Request, res: Response, next: NextFunction): void {
  if ((req.user?.email ?? '').toLowerCase() !== ADMIN_DATABASE_OWNER_EMAIL) {
    res.status(403).json({ ok: false, error: 'admin database is restricted' });
    return;
  }
  next();
}

router.use(requireAuth, requireRole('admin'), requireAdminDatabaseOwner);

router.get('/products', (_req, res) => {
  try {
    const products = ProductModel.findAll();
    res.json({ ok: true, data: products, total: products.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Admin database product list error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

function weeklyCheckRows(product: Product): any[] {
  const rows = getDb().prepare(`
      WITH product_week_dates AS (
        SELECT DISTINCT snapshot_date FROM (
          SELECT snapshot_date FROM panel_funnel WHERE product_id = @productId AND period_days = 7
          UNION
          SELECT snapshot_date FROM panel_engagement WHERE product_id = @productId AND period_days = 7
          UNION
          SELECT snapshot_date FROM panel_revenue WHERE product_id = @productId AND period_days = 7
          UNION
          SELECT snapshot_date FROM panel_addon_content WHERE product_id = @productId AND period_days = 7
        )
        ORDER BY snapshot_date DESC
        LIMIT 4
      )
      SELECT
        d.snapshot_date,
        @productType AS product_type,
        f_event.reach AS event_reach,
        f_event.clicks AS event_clicks,
        f_event.conversions AS event_conversions,
        f_event.wishlist_adds AS event_wishlist_adds,
        f_last.reach AS last_touch_reach,
        f_last.clicks AS last_touch_clicks,
        f_last.conversions AS last_touch_conversions,
        f_last.wishlist_adds AS last_touch_wishlist_adds,
        e.new_users,
        e.active_users,
        r.gross_revenue,
        r.net_revenue,
        r.total_revenue,
        r.addon_revenue,
        r.copies_sold,
        r.addon_entitlements,
        a.total_entitlements AS addon_total_entitlements,
        a.arppu,
        CASE
          WHEN @productType = 'free_referral' THEN 0
          WHEN @productType = 'paid' AND r.copies_sold IS NOT NULL THEN r.copies_sold
          WHEN r.addon_revenue IS NOT NULL AND a.arppu IS NOT NULL AND a.arppu > 0 THEN r.addon_revenue / a.arppu
          WHEN a.total_revenue IS NOT NULL AND a.arppu IS NOT NULL AND a.arppu > 0 THEN a.total_revenue / a.arppu
          WHEN r.addon_entitlements IS NOT NULL THEN r.addon_entitlements
          WHEN a.total_entitlements IS NOT NULL THEN a.total_entitlements
          ELSE NULL
        END AS paid_users,
        CASE
          WHEN @productType = 'free_referral' THEN 'free product'
          WHEN @productType = 'paid' AND r.copies_sold IS NOT NULL THEN 'copies_sold'
          WHEN r.addon_revenue IS NOT NULL AND a.arppu IS NOT NULL AND a.arppu > 0 THEN 'addon_revenue/arppu'
          WHEN a.total_revenue IS NOT NULL AND a.arppu IS NOT NULL AND a.arppu > 0 THEN 'addon_total_revenue/arppu'
          WHEN r.addon_entitlements IS NOT NULL THEN 'addon_entitlements proxy'
          WHEN a.total_entitlements IS NOT NULL THEN 'addon_total_entitlements proxy'
          ELSE NULL
        END AS paid_users_source
      FROM product_week_dates d
      LEFT JOIN panel_funnel f_event
        ON f_event.product_id = @productId
       AND f_event.snapshot_date = d.snapshot_date
       AND f_event.period_days = 7
       AND f_event.attribution = 'event surface'
      LEFT JOIN panel_funnel f_last
        ON f_last.product_id = @productId
       AND f_last.snapshot_date = d.snapshot_date
       AND f_last.period_days = 7
       AND f_last.attribution = 'last-touch surface'
      LEFT JOIN panel_engagement e
        ON e.product_id = @productId
       AND e.snapshot_date = d.snapshot_date
       AND e.period_days = 7
      LEFT JOIN panel_revenue r
        ON r.product_id = @productId
       AND r.snapshot_date = d.snapshot_date
       AND r.period_days = 7
      LEFT JOIN panel_addon_content a
        ON a.product_id = @productId
       AND a.snapshot_date = d.snapshot_date
       AND a.period_days = 7
      ORDER BY d.snapshot_date DESC
    `).all({ productId: product.id, productType: product.product_type }) as any[];

  return rows.map(row => ({
          snapshot_date: row.snapshot_date,
          event_surface: {
            reach: row.event_reach,
            clicks: row.event_clicks,
            conversions: row.event_conversions,
            wishlist_adds: row.event_wishlist_adds,
          },
          last_touch_surface: {
            reach: row.last_touch_reach,
            clicks: row.last_touch_clicks,
            conversions: row.last_touch_conversions,
            wishlist_adds: row.last_touch_wishlist_adds,
          },
          new_users: row.new_users,
          paid_users: row.paid_users == null ? null : Math.round(Number(row.paid_users)),
          paid_users_source: row.paid_users_source,
          active_users: row.active_users,
          total_revenue: product.product_type === 'free_referral'
            ? 0
            : row.net_revenue ?? row.gross_revenue ?? row.total_revenue ?? row.addon_revenue,
        }));
}

function addDaysIso(date: string, delta: number): string {
  const d = new Date(date + 'T12:00:00');
  d.setDate(d.getDate() + delta);
  return d.toISOString().slice(0, 10);
}

function flattenAuditRow(row: any): Record<string, number | null> {
  return {
    event_reach: row.event_surface?.reach ?? null,
    event_clicks: row.event_surface?.clicks ?? null,
    event_conversions: row.event_surface?.conversions ?? null,
    event_wishlist_adds: row.event_surface?.wishlist_adds ?? null,
    last_touch_reach: row.last_touch_surface?.reach ?? null,
    last_touch_clicks: row.last_touch_surface?.clicks ?? null,
    last_touch_conversions: row.last_touch_surface?.conversions ?? null,
    last_touch_wishlist_adds: row.last_touch_surface?.wishlist_adds ?? null,
    new_users: row.new_users ?? null,
    paid_users: row.paid_users ?? null,
    active_users: row.active_users ?? null,
    total_revenue: row.total_revenue ?? null,
  };
}

function diffWeeklyRows(beforeRows: any[], afterRows: any[]): any[] {
  const beforeByDate = new Map(beforeRows.map(row => [row.snapshot_date, flattenAuditRow(row)]));
  const changes: any[] = [];
  for (const after of afterRows) {
    const before = beforeByDate.get(after.snapshot_date) ?? {};
    const afterFlat = flattenAuditRow(after);
    for (const [field, afterValue] of Object.entries(afterFlat)) {
      const beforeValue = (before as Record<string, number | null>)[field] ?? null;
      const beforeNumber = beforeValue == null ? null : Number(beforeValue);
      const afterNumber = afterValue == null ? null : Number(afterValue);
      const same = beforeNumber === afterNumber
        || (beforeNumber != null && afterNumber != null && Math.abs(beforeNumber - afterNumber) < 0.0001);
      if (!same) {
        changes.push({
          snapshot_date: after.snapshot_date,
          field,
          before: beforeValue,
          after: afterValue,
        });
      }
    }
  }
  return changes;
}

function runAdminLightJob(args: string[]): { ok: boolean; stdout: string; stderr: string; status: number | null } {
  const result = spawnSync('npx', ['ts-node', '-r', 'tsconfig-paths/register', 'src/scripts/admin-light-backfill.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 15 * 60 * 1000,
    maxBuffer: 1024 * 1024 * 8,
    env: {
      ...process.env,
      ADMIN_LIGHT_AUDIT: '1',
    },
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
  };
}

router.get('/products/:productId/weekly-check', (req, res) => {
  const product = ProductModel.findById(req.params.productId);
  if (!product) {
    res.status(404).json({ ok: false, error: 'product not found' });
    return;
  }

  try {
    res.json({
      ok: true,
      data: {
        product,
        rows: weeklyCheckRows(product),
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Admin database weekly check error', { message, productId: product.id });
    res.status(500).json({ ok: false, error: message });
  }
});

router.post('/products/:productId/audit-fix', (req, res) => {
  const product = ProductModel.findById(req.params.productId);
  if (!product) {
    res.status(404).json({ ok: false, error: 'product not found' });
    return;
  }
  if ((product.organization ?? '').toUpperCase() === 'FUNCRADLECO LTD') {
    res.status(409).json({
      ok: false,
      error: '当前 Meta Chrome 账号看不到 FUNCRADLECO LTD，已跳过该产品，避免写入无法核验的数据。',
    });
    return;
  }

  try {
    const beforeRows = weeklyCheckRows(product);
    const targetRows = beforeRows.slice(0, 4);
    if (!targetRows.length) {
      res.status(409).json({ ok: false, error: '这个游戏当前没有可用于核对的近 4 周日期。' });
      return;
    }

    const result = runAdminLightJob(['--audit-product', product.id, '--weeks', String(targetRows.length)]);
    const jobs = (result.stdout.match(/\{[^\n]*"ok":[^\n]*\}/g) ?? [])
      .map(line => {
        try {
          const parsed = JSON.parse(line);
          return {
            snapshotDate: parsed.end ?? '',
            panel: parsed.panel ?? '',
            attribution: parsed.attribution,
            ok: Boolean(parsed.ok),
            error: parsed.error,
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (!result.ok && /1675004|429|rate limit|Unable to Load Content|PageUnavailable/i.test(result.stderr + result.stdout)) {
      const afterRows = weeklyCheckRows(product);
      res.status(429).json({
        ok: false,
        error: 'Meta 返回限流或页面不可用，已立即停止。',
        data: { product, jobs, changes: diffWeeklyRows(beforeRows, afterRows), rows: afterRows },
      });
      return;
    }
    if (!result.ok) {
      const afterRows = weeklyCheckRows(product);
      res.status(500).json({
        ok: false,
        error: (result.stderr || result.stdout || 'Meta audit failed').slice(-3000),
        data: { product, jobs, changes: diffWeeklyRows(beforeRows, afterRows), rows: afterRows },
      });
      return;
    }

    const afterRows = weeklyCheckRows(product);
    const changes = diffWeeklyRows(beforeRows, afterRows);
    res.json({
      ok: true,
      data: {
        product,
        checkedWeeks: targetRows.map(row => row.snapshot_date),
        jobs,
        changes,
        rows: afterRows,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Admin database audit-fix error', { message, productId: product.id });
    res.status(500).json({ ok: false, error: message });
  }
});

export default router;
