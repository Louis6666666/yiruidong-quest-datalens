import fs from 'fs';
import path from 'path';
import { chromium } from 'playwright';
import { env } from '@config/env';
import { CookieManager } from '@scraper/cookieManager';

const APP_ID = process.env.APP_ID || '23963943953294730';
const BASE_URL = `https://developers.meta.com/horizon/manage/applications/${APP_ID}/analytics`;
const OUT_DIR = path.resolve(process.cwd(), 'data/csv-inspect');

const PAGES: Array<[string, string]> = [
  ['funnel', `${BASE_URL}/funnel/`],
  ['revenue', `${BASE_URL}/revenue/`],
  ['addon_content', `${BASE_URL}/add-on-content/`],
  ['engagement', `${BASE_URL}/user-engagement/`],
];

async function main() {
  const cookies = CookieManager.load();
  if (!cookies) throw new Error('No cookies found. Run npm run cookies:chrome first.');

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

  const summary: unknown[] = [];

  try {
    for (const [name, url] of PAGES) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
      await page.waitForLoadState('networkidle').catch(() => undefined);
      await page.waitForTimeout(8000);

      const buttons = page.locator('button:has-text("Download CSV"), [role=button]:has-text("Download CSV")');
      const count = await buttons.count();
      console.log(`PAGE ${name}: ${count} Download CSV buttons`);

      for (let i = 0; i < count; i += 1) {
        const button = buttons.nth(i);
        await button.scrollIntoViewIfNeeded().catch(() => undefined);
        await page.waitForTimeout(500);

        try {
          const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
          await button.click({ timeout: 10000 });
          const download = await downloadPromise;
          const suggested = download.suggestedFilename();
          const safeName = suggested.replace(/[^a-zA-Z0-9._-]/g, '_');
          const file = path.join(OUT_DIR, `${name}_${i + 1}_${safeName}`);

          await download.saveAs(file);
          const content = fs.readFileSync(file, 'utf8');
          const lines = content.split(/\r?\n/).filter(Boolean).slice(0, 5);
          const result = { page: name, index: i + 1, suggested, file, lines };

          summary.push(result);
          console.log(JSON.stringify(result, null, 2));
        } catch (err) {
          const result = {
            page: name,
            index: i + 1,
            error: err instanceof Error ? err.message : String(err),
          };
          summary.push(result);
          console.log(JSON.stringify(result, null, 2));
        }
      }
    }
  } finally {
    await page.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }

  console.log('SUMMARY');
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
