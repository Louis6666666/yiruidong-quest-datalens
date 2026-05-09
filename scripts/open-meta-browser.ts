/**
 * One-off helper: launch a visible Chromium with the saved Meta cookies so
 * the operator can manually probe Meta's analytics pages (e.g., to verify
 * whether a 429 / rate limit is currently in effect).
 *
 * Run:
 *   npx ts-node -r tsconfig-paths/register scripts/open-meta-browser.ts
 *
 * The browser stays open until you close it manually. No scraping happens.
 */

import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';

const COOKIE_PATH = path.join(__dirname, '..', 'data', 'cookies.json');
const START_URL = 'https://developers.meta.com/horizon/manage/applications/6743334779111805/analytics/funnel/?start=2025-10-01&end=2025-11-01&preset=custom';

async function main() {
  if (!fs.existsSync(COOKIE_PATH)) {
    console.error(`cookies.json not found at ${COOKIE_PATH}`);
    process.exit(1);
  }
  const cookies = JSON.parse(fs.readFileSync(COOKIE_PATH, 'utf8'));

  console.log('Launching Chromium (visible, persistent until you close it)...');
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 900 },
  });
  await context.addCookies(cookies);

  const page = await context.newPage();
  console.log(`Navigating to:\n  ${START_URL}`);
  await page.goto(START_URL, { waitUntil: 'domcontentloaded' }).catch((err) => {
    console.error('initial navigation failed:', err.message);
  });

  console.log('\nBrowser is open. Try other URLs / panels manually.');
  console.log('Close the window (or Ctrl+C this script) when done.\n');

  // Keep the script alive until the operator closes the window.
  await new Promise<void>((resolve) => {
    browser.on('disconnected', () => resolve());
  });

  console.log('Browser closed. Exiting.');
}

main().catch((err) => {
  console.error('open-meta-browser error:', err);
  process.exit(1);
});
