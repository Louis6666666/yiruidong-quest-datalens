import { chromium, Browser, BrowserContext, Page } from 'playwright';
import fs from 'fs';
import path from 'path';
import { env } from '@config/env';
import { logger } from '@config/logger';

let _browser: Browser | null = null;
let _context: BrowserContext | null = null;

export async function getBrowser(): Promise<Browser> {
  // Check if existing browser is still connected before reusing
  if (_browser && _browser.isConnected()) return _browser;
  if (_browser) {
    // Stale reference — clear it and relaunch
    logger.warn('Browser was disconnected, relaunching...');
 _browser = null;
    _context = null;
  }
  _browser = await chromium.launch({
    headless: env.SCRAPER_HEADLESS,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  logger.info('Playwright browser launched');
  return _browser;
}

export async function getBrowserContext(cookies?: object[]): Promise<BrowserContext> {
  const browser = await getBrowser();

  if (_context) {
    await _context.close();
    _context = null;
  }

  _context = await browser.newContext({
    acceptDownloads: true,
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  });

  if (cookies && cookies.length > 0) {
    await _context.addCookies(cookies as any);
    logger.debug(`Loaded ${cookies.length} cookies into context`);
  }

  return _context;
}

export async function newPage(context?: BrowserContext): Promise<Page> {
  const ctx = context ?? await getBrowserContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(env.SCRAPER_TIMEOUT_MS);
  return page;
}

export async function closeBrowser(): Promise<void> {
  if (_context) {
    try {
      await _context.close();
    } catch {
      // context may already be closed
    }
    _context = null;
  }
  if (_browser) {
    try {
      await _browser.close();
      logger.info('Playwright browser closed');
    } catch {
      // browser may already be closed
    }
    _browser = null;
  }
}

export async function takeScreenshot(page: Page, name: string): Promise<string> {
  const screenshotsDir = env.SCREENSHOTS_DIR;
  if (!fs.existsSync(screenshotsDir)) {
    fs.mkdirSync(screenshotsDir, { recursive: true });
  }
  const filename = `${name}_${Date.now()}.png`;
  const filepath = path.join(screenshotsDir, filename);
  await page.screenshot({ path: filepath, fullPage: true });
  logger.debug(`Screenshot saved: ${filepath}`);
  return filepath;
}
