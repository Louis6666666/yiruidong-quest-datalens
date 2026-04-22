import { chromium } from 'playwright';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { CookieManager } from '@scraper/cookieManager';
import { closeDb } from '@config/database';

const DASHBOARD_URL = env.META_DASHBOARD_BASE_URL ?? 'https://dashboard.oculus.com';

async function main() {
  const browser = await chromium.launch({
    headless: false,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 1000 },
    locale: 'en-US',
  });

  const page = await context.newPage();

  try {
    logger.info(`Opening Meta dashboard: ${DASHBOARD_URL}`);
    await page.goto(DASHBOARD_URL, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
    await tryAutomatedLoginSteps(page);

    logger.info('Complete login/2FA in the browser window. Waiting for dashboard session...');

    await waitForDashboardUrl(page);

    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.waitForTimeout(3000);

    const cookies = await CookieManager.save(context);
    logger.info(`Manual login complete. Saved ${cookies.length} cookies.`);
  } finally {
    await browser.close();
    closeDb();
  }
}

main().catch(err => {
  logger.error('Manual login failed', { message: err instanceof Error ? err.message : String(err) });
  closeDb();
  process.exit(1);
});

async function waitForDashboardUrl(page: { url(): string; waitForTimeout(ms: number): Promise<void> }) {
  const deadline = Date.now() + 30 * 60 * 1000;
  let lastLoggedUrl = '';

  while (Date.now() < deadline) {
    const url = page.url();
    if ((url.includes('dashboard.oculus.com') || url.includes('developers.meta.com/horizon/manage')) && !url.toLowerCase().includes('login')) {
      return;
    }
    if (url !== lastLoggedUrl) {
      logger.info(`Waiting at: ${url}`);
      lastLoggedUrl = url;
    }
    await page.waitForTimeout(1000);
  }

  throw new Error('Timed out waiting for Meta dashboard login to complete.');
}

async function tryAutomatedLoginSteps(page: any) {
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(1500);

  await clickFirst(page, [
    'a:has-text("Log in")',
    'button:has-text("Log in")',
    'a:has-text("Login")',
    'button:has-text("Login")',
  ]);

  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(1500);

  await clickFirst(page, [
    'button:has-text("Continue with email")',
    'a:has-text("Continue with email")',
    'button:has-text("Use mobile number or email")',
    'a:has-text("Use mobile number or email")',
    'div[role="button"]:has-text("email")',
    'button:has-text("email")',
  ]);

  if (env.META_EMAIL) {
    const filledEmail = await fillFirst(page, [
      'input[name="email"]',
      'input[type="email"]',
      '#email',
      'input[data-testid="royal_email"]',
      'input[type="text"]:visible',
    ], env.META_EMAIL);

    if (filledEmail) {
      await clickFirst(page, [
        'div[role="button"]:has-text("Next")',
        'button:has-text("Next")',
        'a:has-text("Next")',
        'div[role="button"]:has-text("Continue")',
        'button:has-text("Continue")',
        'button[type="submit"]',
      ]);
    }
  }

  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(2000);

  await clickFirst(page, [
    'button:has-text("Enter password instead")',
    'div[role="button"]:has-text("Enter password instead")',
    'a:has-text("Enter password instead")',
  ]);

  if (env.META_PASSWORD) {
    const filledPassword = await fillFirst(page, [
      'input[type="password"]:visible',
      'input[name="pass"]',
      '#pass',
      'input[data-testid="royal_pass"]',
    ], env.META_PASSWORD);

    if (filledPassword) {
      await clickFirst(page, [
        'button:has-text("Log in")',
        'button:has-text("Login")',
        'button:has-text("Sign in")',
        'button:has-text("Next")',
        'div[role="button"]:has-text("Log in")',
        'button[type="submit"]',
        'button[name="login"]',
        '[data-testid="royal_login_button"]',
      ]);
    }
  }

  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(2000);
}

async function clickFirst(page: any, selectors: string[]): Promise<boolean> {
  for (const selector of selectors) {
    try {
      const element = await page.$(selector);
      if (element) {
        await element.click();
        logger.info(`Clicked: ${selector}`);
        return true;
      }
    } catch {
      // Try next selector.
    }
  }
  return false;
}

async function fillFirst(page: any, selectors: string[], value: string): Promise<boolean> {
  for (const selector of selectors) {
    try {
      await page.waitForSelector(selector, { state: 'visible', timeout: 3000 });
      await page.fill(selector, value);
      logger.info(`Filled: ${selector}`);
      return true;
    } catch {
      // Try next selector.
    }
  }
  return false;
}
