import fs from 'fs';
import path from 'path';
import { chromium, Page } from 'playwright';
import { env } from '@config/env';
import { getAnalyticsDateRange, getAnalyticsPanelUrl } from '@scraper/analyticsCsvClient';

const APP_ID = process.env.APP_ID || '23963943953294730';
const RANGE = getAnalyticsDateRange();
const OUT_DIR = path.resolve(process.cwd(), `data/lethal-csv-full/${RANGE.startDate}_${RANGE.endDate}`);

async function main() {
  const cookies = JSON.parse(fs.readFileSync('data/cookies.json', 'utf8'));
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const browser = await chromium.launch({
    headless: env.SCRAPER_HEADLESS,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: { width: 1440, height: 1200 },
    locale: 'en-US',
  });
  await context.addCookies(cookies as any);

  const page = await context.newPage();
  page.setDefaultTimeout(env.SCRAPER_TIMEOUT_MS);

  const results: Array<{ label: string; file?: string; suggested?: string; header?: string; error?: string }> = [];

  try {
    const only = process.env.PANEL;
    if (!only || only === 'funnel') await collectFunnel(page, results);
    if (!only || only === 'revenue') await collectRevenue(page, results);
    if (!only || only === 'addon_content') await collectAddonContent(page, results);
    if (!only || only === 'engagement') await collectEngagement(page, results);
  } finally {
    await page.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }

  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(results, null, 2), 'utf8');
  console.log(JSON.stringify(results, null, 2));
}

async function collectFunnel(page: Page, results: any[]) {
  await openPage(page, getAnalyticsPanelUrl(APP_ID, 'funnel'));

  await downloadButton(page, 0, 'funnel_conversion_app_funnel_steps', results);
  await clickTab(page, 'Reach to conversion');
  await downloadButton(page, 0, 'funnel_conversion_reach_to_conversion', results);

  await downloadButton(page, 1, 'funnel_events_by_surface_totals', results);
  await clickTab(page, 'Conversion rates');
  await downloadButton(page, 1, 'funnel_events_by_surface_conversion_rates', results);

  for (const tab of ['Reach', 'Clicks', 'Conversions', 'App adds to wishlist']) {
    await clickTab(page, tab);
    await downloadButton(page, 2, `funnel_time_series_${slug(tab)}`, results);
  }

  await clickTab(page, 'Funnel Steps from Unique Clicks');
  await downloadButton(page, 3, 'funnel_conversion_time_series_unique_clicks', results);
  await clickTab(page, 'Conversions from Wishlist in Last 90 Days');
  await downloadButton(page, 3, 'funnel_conversion_time_series_wishlist_90d', results);

  for (const tab of ['Active wishlists', 'Additions', 'Purchases', 'Deletions']) {
    await clickTab(page, tab);
    await downloadButton(page, 4, `funnel_wishlist_time_series_${slug(tab)}`, results);
  }
}

async function collectRevenue(page: Page, results: any[]) {
  await openPage(page, getAnalyticsPanelUrl(APP_ID, 'revenue'));
  await downloadAllVisible(page, 'revenue', results);
}

async function collectAddonContent(page: Page, results: any[]) {
  await openPage(page, getAnalyticsPanelUrl(APP_ID, 'add-on-content'));

  for (const tab of ['Entitlements', 'Bundles', 'First-time vs recurring', 'ARPU', 'ARPPU']) {
    await clickTab(page, tab);
    await downloadButton(page, 0, `addon_time_series_${slug(tab)}`, results);
  }

  await downloadButton(page, 1, 'addon_entitlement_sources', results);
  await downloadButton(page, 2, 'addon_items', results);
}

async function collectEngagement(page: Page, results: any[]) {
  await openPage(page, getAnalyticsPanelUrl(APP_ID, 'user-engagement'));

  await downloadButton(page, 0, 'engagement_active_users_daily', results);

  await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'New users');
  await downloadButton(page, 1, 'engagement_growth_new_users_previous_30_days', results);

  for (const timeframe of ['Previous 7 days', 'Previous 30 days']) {
    await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Retained users');
    await setComboboxByText(page, /Previous 7 days|Previous 30 days/, timeframe);
    await downloadButton(page, 1, `engagement_growth_retained_users_${slug(timeframe)}`, results);
  }

  for (const timeframe of ['Previous 7 days', 'Previous 30 days']) {
    await setComboboxByText(page, /New users|Retained users|Resurrected users/, 'Resurrected users');
    await setComboboxByText(page, /Previous 7 days|Previous 30 days/, timeframe);
    await downloadButton(page, 1, `engagement_growth_resurrected_users_${slug(timeframe)}`, results);
  }

  await downloadButton(page, 2, 'engagement_average_time_spent_per_user', results);
  await downloadButton(page, 3, 'engagement_average_time_spent_per_session', results);

  for (const cohort of ['Weekly', 'Monthly']) {
    for (const timeframe of ['Seven days', 'Thirty days']) {
      await setComboboxByText(page, /Weekly|Monthly/, cohort);
      await setComboboxByText(page, /Seven days|Thirty days/, timeframe);
      await downloadButton(page, 4, `engagement_retention_${slug(cohort)}_${slug(timeframe)}`, results);
    }
  }
}

async function openPage(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(8000);
}

async function clickTab(page: Page, name: string) {
  const tab = page.getByRole('tab', { name, exact: true }).first();
  if (await tab.count() === 0) return;
  await tab.scrollIntoViewIfNeeded().catch(() => undefined);
  await tab.click().catch(() => undefined);
  await page.waitForTimeout(1500);
}

async function setComboboxByText(page: Page, currentPattern: RegExp, option: string) {
  const combobox = page.locator('[role=combobox]:visible')
    .filter({ hasText: currentPattern })
    .first();
  await combobox.scrollIntoViewIfNeeded().catch(() => undefined);
  await combobox.click();
  await page.waitForTimeout(700);
  const target = page.getByRole('option', { name: option, exact: true }).first();
  if (await target.count()) {
    await target.click();
  } else {
    await page.getByText(option, { exact: true }).last().click();
  }
  await page.waitForTimeout(2000);
}

async function downloadAllVisible(page: Page, prefix: string, results: any[]) {
  const count = await page.locator('[role=button]:has-text("Download CSV")').count();
  for (let index = 0; index < count; index += 1) {
    await downloadButton(page, index, `${prefix}_${index + 1}`, results);
  }
}

async function downloadButton(page: Page, index: number, label: string, results: any[]) {
  const button = page.locator('[role=button]:has-text("Download CSV")').nth(index);
  try {
    await button.scrollIntoViewIfNeeded().catch(() => undefined);
    await page.waitForTimeout(400);
    const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
    await button.click({ timeout: 10000 });
    const download = await downloadPromise;
    const suggested = download.suggestedFilename();
    const file = path.join(OUT_DIR, `${label}__${suggested.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
    await download.saveAs(file);
    const header = fs.readFileSync(file, 'utf8').split(/\r?\n/).find(Boolean);
    results.push({ label, suggested, file, header });
    console.log(`downloaded ${label}: ${suggested}`);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    results.push({ label, error });
    console.log(`failed ${label}: ${error}`);
  }
}

function slug(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
