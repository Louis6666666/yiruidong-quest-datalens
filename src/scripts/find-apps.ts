import fs from 'fs';
import { chromium } from 'playwright';

const COOKIES_PATH = 'data/cookies.json';
const SCREENSHOT_DIR = 'data/screenshots';
const ORG_ID = '110983131488797';

async function main() {
  const cookies = JSON.parse(fs.readFileSync(COOKIES_PATH, 'utf8'));
  const browser = await chromium.launch({ headless: false, args: ['--no-sandbox'] });
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
  });
  await context.addCookies(cookies);
  const page = await context.newPage();

  // Try different URLs that might list all apps
  const urls = [
    `https://developers.meta.com/horizon/manage/organizations/${ORG_ID}/apps`,
    `https://developers.meta.com/horizon/manage/organizations/${ORG_ID}/`,
    'https://developers.meta.com/horizon/manage/',
  ];

  for (const url of urls) {
    console.log(`\nTrying: ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(3000);

    const currentUrl = page.url();
    console.log('Landed on:', currentUrl);

    // Check if page loaded content
    const hasError = await page.evaluate(() => document.body.innerText.includes('Page not found'));
    if (hasError) {
      console.log('Page not found, trying next...');
      continue;
    }

    // Take screenshot
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: `${SCREENSHOT_DIR}/find-apps.png`, fullPage: true });

    // Extract all links with numeric IDs
    const links = await page.evaluate(() => {
      const results: string[] = [];
      document.querySelectorAll('a').forEach(a => {
        const href = a.href;
        const text = a.innerText.trim().substring(0, 80);
        if (href.match(/\d{10,}/) && text) {
          results.push(`${text} → ${href}`);
        }
      });
      return [...new Set(results)];
    });

    if (links.length) {
      console.log('\n=== Links with App IDs ===');
      links.forEach(l => console.log(`  ${l}`));
    }

    // Dump page text
    const text = await page.evaluate(() => document.body.innerText.substring(0, 5000));
    console.log('\n=== Page Text ===');
    console.log(text);
    break;
  }

  // Also try: use JS to click the Apps sidebar link via evaluate
  console.log('\n--- Attempting JS click on Apps sidebar ---');
  await page.evaluate(() => {
    const appsEl = Array.from(document.querySelectorAll('a, div, span'))
      .find(el => el.textContent?.trim() === 'Apps' && el.closest('nav, [role=navigation], aside'));
    if (appsEl) (appsEl as HTMLElement).click();
  });
  await page.waitForTimeout(5000);

  const afterClickUrl = page.url();
  console.log('After Apps click URL:', afterClickUrl);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/find-apps-after-click.png`, fullPage: true });

  // Extract info from new page
  const links2 = await page.evaluate(() => {
    const results: string[] = [];
    document.querySelectorAll('a').forEach(a => {
      const href = a.href;
      const text = a.innerText.trim().substring(0, 80);
      if (href.match(/\d{10,}/) && text) {
        results.push(`${text} → ${href}`);
      }
    });
    return [...new Set(results)];
  });
  if (links2.length) {
    console.log('\n=== Links after click ===');
    links2.forEach(l => console.log(`  ${l}`));
  }

  const text2 = await page.evaluate(() => document.body.innerText.substring(0, 5000));
  console.log('\n=== Page Text after click ===');
  console.log(text2);

  console.log('\nDone. Browser stays open 30s.');
  await page.waitForTimeout(30000);
  await browser.close();
}

main().catch(err => { console.error(err); process.exit(1); });
