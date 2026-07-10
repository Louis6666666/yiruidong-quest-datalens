import { closeDb, getDb } from '@config/database';
import { logger } from '@config/logger';
import { CookieManager } from '@meta/cookieManager';
import { closeBrowser, getBrowserContext } from '@meta/browser';
import { bypassCurrentCooldownForProcess } from '@meta/pacing';
import { ProductModel } from '@models/productModel';
import { getAnalyticsDateRange } from '@meta/urls';
import { openAnalyticsPanel, scrapeChartKpi, clickTab, setComboboxByText } from '@scraper/analyticsCsvClient';
import { setFunnelAttribution } from '@collectors/funnel';
import { projectEngagementToRaw, projectFunnelToRaw, projectRevenueToRaw } from '@services/rawMetricProjector';
import type { Product } from '../types/panels';
import type { FunnelAttribution } from '@scraper/analyticsCsvClient';

type CorePanel = 'funnel' | 'engagement' | 'revenue';

interface Args {
  auto: boolean;
  productId?: string;
  auditProductId?: string;
  start?: string;
  end?: string;
  panel?: CorePanel;
  attribution?: FunnelAttribution;
  max: number;
  weeks: number;
  skipEnds: Set<string>;
  skipProducts: Set<string>;
}

interface Job {
  product: Product;
  start: string;
  end: string;
  panel: CorePanel;
  attribution?: FunnelAttribution;
}

function usage(): never {
  throw new Error(
    'Usage: npx ts-node -r tsconfig-paths/register src/scripts/admin-light-backfill.ts ' +
    '--auto [--max N] [--skip-product NAME_OR_ID] OR --product ID --start YYYY-MM-DD --end YYYY-MM-DD --panel funnel|engagement|revenue ' +
    '[--attribution "event surface"|"last-touch surface"] OR --audit-product ID [--weeks 4]',
  );
}

function parseArgs(argv: string[]): Args {
  const out: Args = { auto: false, max: 1, weeks: 4, skipEnds: new Set(), skipProducts: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--auto') out.auto = true;
    else if (key === '--max' && value) { out.max = Math.max(1, Number(value) || 1); i += 1; }
    else if (key === '--weeks' && value) { out.weeks = Math.max(1, Math.min(12, Number(value) || 4)); i += 1; }
    else if (key === '--skip-end' && value) { out.skipEnds.add(value); i += 1; }
    else if (key === '--skip-product' && value) { out.skipProducts.add(value.toLowerCase()); i += 1; }
    else if (key === '--audit-product' && value) { out.auditProductId = value; i += 1; }
    else if (key === '--product' && value) { out.productId = value; i += 1; }
    else if (key === '--start' && value) { out.start = value; i += 1; }
    else if (key === '--end' && value) { out.end = value; i += 1; }
    else if (key === '--panel' && value) {
      if (!['funnel', 'engagement', 'revenue'].includes(value)) usage();
      out.panel = value as CorePanel;
      i += 1;
    } else if (key === '--attribution' && value) {
      if (value !== 'event surface' && value !== 'last-touch surface') usage();
      out.attribution = value as FunnelAttribution;
      i += 1;
    } else usage();
  }
  if (!out.auto && !out.auditProductId && (!out.productId || !out.start || !out.end || !out.panel)) usage();
  return out;
}

function addDaysIso(date: string, delta: number): string {
  const d = new Date(date + 'T12:00:00');
  d.setDate(d.getDate() + delta);
  return d.toISOString().slice(0, 10);
}

function latestAdminWeeks(): string[] {
  return getDb().prepare(`
    SELECT DISTINCT snapshot_date FROM (
      SELECT snapshot_date FROM panel_funnel WHERE period_days = 7
      UNION SELECT snapshot_date FROM panel_engagement WHERE period_days = 7
      UNION SELECT snapshot_date FROM panel_revenue WHERE period_days = 7
    )
    ORDER BY snapshot_date DESC
    LIMIT 4
  `).all().map((r: any) => r.snapshot_date);
}

function latestProductWeeks(productId: string, limit: number): string[] {
  return getDb().prepare(`
    SELECT DISTINCT snapshot_date FROM (
      SELECT snapshot_date FROM panel_funnel WHERE product_id = ? AND period_days = 7
      UNION SELECT snapshot_date FROM panel_engagement WHERE product_id = ? AND period_days = 7
      UNION SELECT snapshot_date FROM panel_revenue WHERE product_id = ? AND period_days = 7
    )
    ORDER BY snapshot_date DESC
    LIMIT ?
  `).all(productId, productId, productId, limit).map((r: any) => r.snapshot_date);
}

function rowExists(table: string, productId: string, snapshotDate: string, extra = ''): boolean {
  const row = getDb().prepare(`
    SELECT 1 FROM ${table}
    WHERE product_id = ? AND snapshot_date = ? AND period_days = 7 ${extra}
    LIMIT 1
  `).get(productId, snapshotDate);
  return !!row;
}

function makeAutoJobs(max: number, skipEnds: Set<string>, skipProducts: Set<string>): Job[] {
  const weeks = latestAdminWeeks().filter(date => !skipEnds.has(date));
  const products = ProductModel.findAll().filter(product => {
    return !skipProducts.has(product.id.toLowerCase()) && !skipProducts.has(product.name.toLowerCase());
  });
  const jobs: Job[] = [];
  for (const snapshotDate of weeks) {
    const start = addDaysIso(snapshotDate, -6);
    for (const product of products) {
      if (!rowExists('panel_funnel', product.id, snapshotDate, "AND attribution = 'last-touch surface'")) {
        jobs.push({ product, start, end: snapshotDate, panel: 'funnel', attribution: 'last-touch surface' });
        if (jobs.length >= max) return jobs;
      }
      if (!rowExists('panel_funnel', product.id, snapshotDate, "AND attribution = 'event surface'")) {
        jobs.push({ product, start, end: snapshotDate, panel: 'funnel', attribution: 'event surface' });
        if (jobs.length >= max) return jobs;
      }
      if (!rowExists('panel_engagement', product.id, snapshotDate)) {
        jobs.push({ product, start, end: snapshotDate, panel: 'engagement' });
        if (jobs.length >= max) return jobs;
      }
      if (product.product_type !== 'free_referral' && !rowExists('panel_revenue', product.id, snapshotDate)) {
        jobs.push({ product, start, end: snapshotDate, panel: 'revenue' });
        if (jobs.length >= max) return jobs;
      }
    }
  }
  return jobs;
}

function makeAuditJobs(product: Product, weeks: number): Job[] {
  const jobs: Job[] = [];
  for (const snapshotDate of latestProductWeeks(product.id, weeks)) {
    const start = addDaysIso(snapshotDate, -6);
    jobs.push({ product, start, end: snapshotDate, panel: 'funnel', attribution: 'event surface' });
    jobs.push({ product, start, end: snapshotDate, panel: 'funnel', attribution: 'last-touch surface' });
    jobs.push({ product, start, end: snapshotDate, panel: 'engagement' });
    if (product.product_type !== 'free_referral') {
      jobs.push({ product, start, end: snapshotDate, panel: 'revenue' });
    }
  }
  return jobs;
}

async function scrapeFunnelCore(
  page: any,
  product: Product,
  start: string,
  end: string,
  attribution: FunnelAttribution = 'last-touch surface',
): Promise<void> {
  await openAnalyticsPanel(page, product, 'funnel', { startDate: start, endDate: end });
  await setFunnelAttribution(page, attribution);
  for (const name of ['Totals', 'Events', 'Surface totals']) {
    if (await clickTab(page, name)) break;
  }
  const totals = await page.evaluate(() => {
    const big: { text: string; numeric: number; top: number }[] = [];
    const els = Array.from(document.querySelectorAll('*')) as HTMLElement[];
    for (const el of els) {
      const fs = parseFloat(window.getComputedStyle(el).fontSize) || 0;
      if (fs < 26) continue;
      const text = Array.from(el.childNodes)
        .filter(n => n.nodeType === Node.TEXT_NODE)
        .map(n => (n.textContent ?? '').trim())
        .join('')
        .trim();
      if (!/^\d{1,3}(,\d{3})*$/.test(text)) continue;
      const numeric = Number(text.replace(/,/g, ''));
      if (!Number.isFinite(numeric)) continue;
      big.push({ text, numeric, top: el.getBoundingClientRect().top });
    }
    big.sort((a, b) => a.top - b.top);
    const out: { text: string; numeric: number }[] = [];
    for (const item of big) {
      if (out.some(x => x.text === item.text && Math.abs((x as any).top - item.top) < 5)) continue;
      out.push(item);
    }
    return out.slice(0, 4).map(x => x.numeric);
  });
  if (totals.length < 4) throw new Error(`funnel totals not found; got ${JSON.stringify(totals)}`);
  getDb().prepare(`
    INSERT INTO panel_funnel (
      product_id, snapshot_date, period_days, attribution, delay_days,
      reach, clicks, conversions, wishlist_adds, run_id
    ) VALUES (?, ?, 7, ?, 3, ?, ?, ?, ?, ?)
    ON CONFLICT(product_id, snapshot_date, period_days, attribution) DO UPDATE SET
      reach=excluded.reach, clicks=excluded.clicks,
      conversions=excluded.conversions, wishlist_adds=excluded.wishlist_adds,
      run_id=excluded.run_id
  `).run(product.id, end, attribution, totals[0], totals[1], totals[2], totals[3], `admin-light-funnel-${end}-${attribution.replace(/\W+/g, '-')}`);
  projectFunnelToRaw({
    product_id: product.id,
    snapshot_date: end,
    period_days: 7,
    attribution,
    delay_days: 3,
    reach: totals[0],
    clicks: totals[1],
    conversions: totals[2],
    wishlist_adds: totals[3],
    run_id: `admin-light-funnel-${end}-${attribution.replace(/\W+/g, '-')}`,
  });
}

async function scrapeEngagementCore(page: any, product: Product, start: string, end: string): Promise<void> {
  await openAnalyticsPanel(page, product, 'user-engagement', { startDate: start, endDate: end });
  const kpis: Record<string, number | undefined> = {};
  kpis.active_users = (await scrapeChartKpi(page, 0, 'engagement_kpi_active_users'))?.numeric;
  await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'New users');
  kpis.new_users = (await scrapeChartKpi(page, 1, 'engagement_kpi_growth_new_users'))?.numeric;
  await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Retained users');
  await setComboboxByText(page, /Previous 7 days|Previous 30 days/, 'Previous 7 days');
  kpis.retained_7d = (await scrapeChartKpi(page, 1, 'engagement_kpi_growth_retained_previous_7_days'))?.numeric;
  await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Retained users');
  await setComboboxByText(page, /Previous 7 days|Previous 30 days/, 'Previous 30 days');
  kpis.retained_30d = (await scrapeChartKpi(page, 1, 'engagement_kpi_growth_retained_previous_30_days'))?.numeric;
  if (kpis.active_users == null || kpis.new_users == null) {
    throw new Error(`engagement core KPI missing: ${JSON.stringify(kpis)}`);
  }
  getDb().prepare(`
    INSERT INTO panel_engagement (
      product_id, snapshot_date, period_days,
      active_users, new_users, retained_7d, retained_30d, run_id
    ) VALUES (?, ?, 7, ?, ?, ?, ?, ?)
    ON CONFLICT(product_id, snapshot_date, period_days) DO UPDATE SET
      active_users=excluded.active_users,
      new_users=excluded.new_users,
      retained_7d=excluded.retained_7d,
      retained_30d=excluded.retained_30d,
      run_id=excluded.run_id
  `).run(product.id, end, kpis.active_users, kpis.new_users, kpis.retained_7d ?? null, kpis.retained_30d ?? null, `admin-light-engagement-${end}`);
  projectEngagementToRaw({
    product_id: product.id,
    snapshot_date: end,
    period_days: 7,
    active_users: kpis.active_users,
    new_users: kpis.new_users,
    retained_7d: kpis.retained_7d,
    retained_30d: kpis.retained_30d,
    run_id: `admin-light-engagement-${end}`,
  });
}

async function scrapeRevenueCore(page: any, product: Product, start: string, end: string): Promise<void> {
  if (product.product_type === 'free_referral') return;
  await openAnalyticsPanel(page, product, 'revenue', { startDate: start, endDate: end });
  const totalRevenue = (await scrapeChartKpi(page, 0, 'revenue_total_revenue'))?.numeric;
  let copiesSold: number | undefined;
  let addonRevenue: number | undefined;
  let addonEntitlements: number | undefined;
  if (product.product_type === 'paid') {
    await clickTab(page, 'Copies sold');
    copiesSold = (await scrapeChartKpi(page, 1, 'revenue_copies_sold'))?.numeric;
    await clickTab(page, 'Revenue (USD)');
    addonRevenue = (await scrapeChartKpi(page, 3, 'revenue_addon_revenue_usd'))?.numeric;
    await clickTab(page, 'Entitlements');
    addonEntitlements = (await scrapeChartKpi(page, 3, 'revenue_addon_entitlements'))?.numeric;
  } else {
    addonRevenue = (await scrapeChartKpi(page, 2, 'revenue_addon_revenue_usd'))?.numeric;
    await clickTab(page, 'Entitlements');
    addonEntitlements = (await scrapeChartKpi(page, 2, 'revenue_addon_entitlements'))?.numeric;
  }
  if (totalRevenue == null && addonRevenue == null && copiesSold == null) {
    throw new Error('revenue core KPI missing');
  }
  getDb().prepare(`
    INSERT INTO panel_revenue (
      product_id, snapshot_date, period_days,
      total_revenue, gross_revenue, net_revenue, addon_revenue,
      copies_sold, addon_entitlements, run_id
    ) VALUES (?, ?, 7, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(product_id, snapshot_date, period_days) DO UPDATE SET
      total_revenue=excluded.total_revenue,
      gross_revenue=excluded.gross_revenue,
      net_revenue=excluded.net_revenue,
      addon_revenue=excluded.addon_revenue,
      copies_sold=excluded.copies_sold,
      addon_entitlements=excluded.addon_entitlements,
      run_id=excluded.run_id
  `).run(
    product.id,
    end,
    totalRevenue ?? addonRevenue ?? null,
    totalRevenue ?? addonRevenue ?? null,
    totalRevenue ?? addonRevenue ?? null,
    addonRevenue ?? (product.product_type === 'free_iap' ? totalRevenue : 0) ?? null,
    copiesSold ?? (product.product_type === 'paid' ? null : 0),
    addonEntitlements ?? null,
    `admin-light-revenue-${end}`,
  );
  projectRevenueToRaw({
    product_id: product.id,
    snapshot_date: end,
    period_days: 7,
    total_revenue: totalRevenue ?? addonRevenue ?? undefined,
    gross_revenue: totalRevenue ?? addonRevenue ?? undefined,
    net_revenue: totalRevenue ?? addonRevenue ?? undefined,
    addon_revenue: addonRevenue ?? (product.product_type === 'free_iap' ? totalRevenue : 0) ?? undefined,
    copies_sold: copiesSold ?? (product.product_type === 'paid' ? undefined : 0),
    addon_entitlements: addonEntitlements,
    run_id: `admin-light-revenue-${end}`,
  });
}

async function runJob(page: any, job: Job): Promise<void> {
  logger.info(`[admin-light] ${job.product.name} ${job.panel}${job.attribution ? ` ${job.attribution}` : ''} ${job.start}..${job.end}`);
  if (job.panel === 'funnel') await scrapeFunnelCore(page, job.product, job.start, job.end, job.attribution);
  if (job.panel === 'engagement') await scrapeEngagementCore(page, job.product, job.start, job.end);
  if (job.panel === 'revenue') await scrapeRevenueCore(page, job.product, job.start, job.end);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  bypassCurrentCooldownForProcess();
  const cookies = CookieManager.load();
  if (!cookies?.length) throw new Error('No Meta cookies available');
  const jobs = args.auto
    ? makeAutoJobs(args.max, args.skipEnds, args.skipProducts)
    : args.auditProductId
      ? makeAuditJobs(ProductModel.findById(args.auditProductId)!, args.weeks)
      : [{
        product: ProductModel.findById(args.productId!)!,
        start: args.start!,
        end: args.end!,
        panel: args.panel!,
        attribution: args.panel === 'funnel' ? (args.attribution ?? 'last-touch surface') : undefined,
      }];
  if (jobs.some(j => !j.product)) throw new Error('Product not found');
  console.log(JSON.stringify({ planned: jobs.map(j => ({ product: j.product.name, panel: j.panel, attribution: j.attribution ?? '', start: j.start, end: j.end })) }, null, 2));

  const context = await getBrowserContext(cookies as any);
  const page = await context.newPage();
  page.setDefaultTimeout(90_000);
  const done: string[] = [];
  const failed: { job: string; error: string }[] = [];
  try {
    for (const job of jobs) {
      const label = `${job.product.name} ${job.panel} ${job.end}`;
      try {
        await runJob(page, job);
        done.push(label);
        console.log(JSON.stringify({ ok: true, product: job.product.name, panel: job.panel, end: job.end }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failed.push({ job: label, error: message });
        console.log(JSON.stringify({ ok: false, job: label, error: message }));
        if (/1675004|429|rate limit/i.test(message)) throw err;
      }
    }
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
    await closeBrowser().catch(() => undefined);
    closeDb();
  }
  console.log(JSON.stringify({ done, failed }, null, 2));
}

main().catch(async err => {
  console.error('[admin-light-backfill] fatal:', err instanceof Error ? err.stack ?? err.message : err);
  await closeBrowser().catch(() => undefined);
  closeDb();
  process.exit(1);
});
