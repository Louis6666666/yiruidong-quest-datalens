/**
 * One-off: verify whether the saved Meta cookies can open a product's
 * dashboard page. Reads the App ID from argv, loads cookies, opens the
 * URL headless, captures page title + a small DOM snippet, then closes.
 *
 * Run:
 *   npx ts-node -r tsconfig-paths/register scripts/probe-product-url.ts <appId>
 */
import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';

const COOKIE_PATH = path.join(__dirname, '..', 'data', 'cookies.json');

async function main() {
  const appId = process.argv[2];
  if (!appId || !/^\d+$/.test(appId)) {
    console.error('usage: probe-product-url.ts <numeric App ID>');
    process.exit(2);
  }
  if (!fs.existsSync(COOKIE_PATH)) {
    console.error(`cookies.json not found at ${COOKIE_PATH}`);
    process.exit(1);
  }

  const cookies = JSON.parse(fs.readFileSync(COOKIE_PATH, 'utf8'));
  const url = `https://developers.meta.com/horizon/manage/applications/${appId}/`;

  console.log(`Probing ${url}`);
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  await ctx.addCookies(cookies);
  const page = await ctx.newPage();

  const startedAt = Date.now();
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch((err) => {
    console.error('navigation error:', err.message);
    return null;
  });
  const httpStatus = response?.status?.() ?? -1;
  const finalUrl = page.url();
  const title = await page.title().catch(() => '');

  // Wait for either the app-name region to appear or 5s pass.
  await page.waitForTimeout(5000);

  // Collect three signals about access:
  //   1. h1 / app-name element
  //   2. body text (first 400 chars)
  //   3. presence of "Permission denied" / "not authorized" markers
  const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 800) ?? '').catch(() => '');
  const headline = await page.evaluate(() => {
    const h = document.querySelector('h1, h2, [class*="AppName"], [data-testid*="app"]');
    return h ? (h.textContent ?? '').trim() : '';
  }).catch(() => '');

  const deniedMatch = bodyText.match(/permission denied|not authorized|sign in to continue|access denied/i);
  const loginRedirect = finalUrl.includes('/login') || finalUrl.includes('account/login') || finalUrl.includes('m.facebook.com/login');

  console.log('\n=== probe result ===');
  console.log('HTTP status     :', httpStatus);
  console.log('Elapsed ms      :', Date.now() - startedAt);
  console.log('Final URL       :', finalUrl);
  console.log('Page title      :', title);
  console.log('Headline DOM    :', headline);
  console.log('Login redirect  :', loginRedirect);
  console.log('Denied phrase   :', deniedMatch ? deniedMatch[0] : '(none)');
  console.log('---first 800 chars of body text---');
  console.log(bodyText);
  console.log('-----------------------------------');

  if (httpStatus === 200 && !loginRedirect && !deniedMatch && (headline || bodyText.length > 100)) {
    console.log('\n✓ accessible');
  } else {
    console.log('\n✗ NOT accessible / unclear');
  }

  await browser.close();
}

main().catch((err) => {
  console.error('probe crashed:', err);
  process.exit(1);
});
