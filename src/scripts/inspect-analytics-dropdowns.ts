import fs from 'fs';
import { chromium } from 'playwright';
import { env } from '@config/env';

declare const document: any;

const APP_ID = process.env.APP_ID || '23963943953294730';
const BASE_URL = `https://developers.meta.com/horizon/manage/applications/${APP_ID}/analytics`;

const PAGES: Record<string, string> = {
  funnel: `${BASE_URL}/funnel/`,
  addon: `${BASE_URL}/add-on-content/`,
  engagement: `${BASE_URL}/user-engagement/`,
};

async function main() {
  const cookies = JSON.parse(fs.readFileSync('data/cookies.json', 'utf8'));
  const browser = await chromium.launch({
    headless: env.SCRAPER_HEADLESS,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1200 },
    locale: 'en-US',
  });
  await context.addCookies(cookies as any);

  const page = await context.newPage();
  page.setDefaultTimeout(env.SCRAPER_TIMEOUT_MS);

  try {
    for (const [name, url] of Object.entries(PAGES)) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
      await page.waitForLoadState('networkidle').catch(() => undefined);
      await page.waitForTimeout(8000);

      const dropdowns = page.locator('[role=button]:has-text("Open Dropdown")');
      const count = await dropdowns.count();
      console.log(`==== ${name}: ${count} dropdowns ====`);

      for (let i = 0; i < count; i += 1) {
        const dropdown = dropdowns.nth(i);
        await dropdown.scrollIntoViewIfNeeded().catch(() => undefined);
        await page.waitForTimeout(300);
        await dropdown.click().catch(err => console.log(`dropdown ${i + 1} click error: ${err.message}`));
        await page.waitForTimeout(1000);

        const items = await page.evaluate(() => {
          const pattern = /Reach|Click|Conversion|Wishlist|Revenue|Entitlements|Bundles|First|Recurring|ARPU|ARPPU|New users|Retained|Resurrected|Previous|Seven|Thirty|Weekly|Monthly|Export|CSV|Download|Active users|Average Time/i;
          return Array.from(document.querySelectorAll('[role=menuitem],[role=option],[role=button],button,span,div'))
            .map((element: any) => {
              const rect = element.getBoundingClientRect();
              return {
                text: (element.innerText || element.textContent || '').trim(),
                role: element.getAttribute('role'),
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                w: Math.round(rect.width),
                h: Math.round(rect.height),
              };
            })
            .filter((item: any) => item.text && item.w > 0 && item.h > 0 && pattern.test(item.text))
            .slice(-120);
        });

        console.log(`dropdown ${i + 1}`);
        console.log(JSON.stringify(items, null, 2));
        await page.keyboard.press('Escape').catch(() => undefined);
        await page.waitForTimeout(500);
      }
    }
  } finally {
    await page.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
