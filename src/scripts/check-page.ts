import fs from 'fs';
import { chromium, Page } from 'playwright';

const APP_ID = '23963943953294730';
const COOKIES_PATH = 'data/cookies.json';
const SCREENSHOT_DIR = 'data/screenshots';

async function main() {
  const cookies = JSON.parse(fs.readFileSync(COOKIES_PATH, 'utf8'));
  const browser = await chromium.launch({ headless: false, args: ['--no-sandbox'] });
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: { width: 1440, height: 1200 },
    locale: 'en-US',
  });
  await context.addCookies(cookies);
  const page = await context.newPage();

  const panels = [
    { name: 'overview', path: 'analytics' },
    { name: 'funnel', path: 'analytics/funnel' },
    { name: 'revenue', path: 'analytics/revenue' },
    { name: 'addon-content', path: 'analytics/add-on-content' },
    { name: 'user-engagement', path: 'analytics/user-engagement' },
  ];

  for (const panel of panels) {
    const url = `https://developers.meta.com/horizon/manage/applications/${APP_ID}/${panel.path}/`;
    console.log(`Opening ${panel.name}: ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(5000);

    // Scroll to bottom to capture full page
    await autoScroll(page);
    await page.waitForTimeout(2000);

    const screenshotPath = `${SCREENSHOT_DIR}/check-${panel.name}.png`;
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.log(`Screenshot: ${screenshotPath}`);
  }

  console.log('All screenshots saved. Browser will stay open for 3 minutes.');
  await page.waitForTimeout(180000);
  await browser.close();
}

async function autoScroll(page: Page) {
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      let totalHeight = 0;
      const distance = 400;
      const timer = setInterval(() => {
        window.scrollBy(0, distance);
        totalHeight += distance;
        if (totalHeight >= document.body.scrollHeight) {
          clearInterval(timer);
          window.scrollTo(0, 0);
          resolve();
        }
      }, 200);
    });
  });
}

main().catch(err => { console.error(err); process.exit(1); });
