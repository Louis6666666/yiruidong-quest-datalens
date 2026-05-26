import { chromium, Browser, BrowserContext, Page } from 'playwright';
import fs from 'fs';
import path from 'path';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { installHttpRateLimitListener } from './rateLimit';

// Browser is shared (cheap to reuse). Contexts are per-scrape and isolated —
// closing one no longer affects an in-flight sibling scrape.
let _browser: Browser | null = null;

export async function getBrowser(): Promise<Browser> {
  if (_browser && _browser.isConnected()) return _browser;
  if (_browser) {
    logger.warn('Browser was disconnected, relaunching...');
    _browser = null;
  }
  _browser = await chromium.launch({
    headless: env.SCRAPER_HEADLESS,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  logger.info('Playwright browser launched');
  return _browser;
}

/**
 * Create a fresh, isolated browser context. Caller owns its lifecycle and must
 * call `context.close()` (or use `withScrapeSession`) when finished.
 */
export async function getBrowserContext(cookies?: object[]): Promise<BrowserContext> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    acceptDownloads: true,
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  });

  if (cookies && cookies.length > 0) {
    await context.addCookies(cookies as any);
    logger.debug(`Loaded ${cookies.length} cookies into context`);
  }

  // Watch every response for HTTP 429/503 from Meta — engages global cooldown
  // immediately even when the scraper code is mid-loop. Without this, today's
  // pattern was: Meta returns 429 on graphql, our DOM-text detection misses
  // it (no rate-limit phrase on page), and we burn ~60s clicking dead
  // download buttons before moving on. Cooldown now fires at status-code
  // layer.
  installHttpRateLimitListener(context);

  return context;
}

export async function newPage(context?: BrowserContext): Promise<Page> {
  const ctx = context ?? await getBrowserContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(env.SCRAPER_TIMEOUT_MS);
  return page;
}

/**
 * Run `fn` with a fresh, isolated context that is closed even if `fn` throws.
 */
export async function withScrapeSession<T>(
  cookies: object[] | undefined,
  fn: (ctx: BrowserContext) => Promise<T>,
): Promise<T> {
  const context = await getBrowserContext(cookies);
  try {
    return await fn(context);
  } finally {
    try {
      await context.close();
    } catch {
      // already closed
    }
  }
}

export async function closeBrowser(): Promise<void> {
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
