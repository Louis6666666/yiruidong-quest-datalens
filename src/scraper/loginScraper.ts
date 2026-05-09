/**
 * Meta Developer Dashboard Login Scraper
 * Target: dashboard.oculus.com (redirects through Meta/Facebook auth)
 *
 * Login flow:
 *   1. Navigate to dashboard.oculus.com
 *   2. Redirected to Facebook OAuth / Meta login
 *   3. Enter email → continue
 *   4. Enter password → login
 *   5. Handle 2FA if prompted (OTP via email/authenticator)
 *   6. Wait for dashboard to load
 *   7. Save cookies
 */

import { Page } from 'playwright';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { getBrowserContext, newPage, takeScreenshot } from './browser';
import { CookieManager } from './cookieManager';

/**
 * Jittered post-input wait. Login flow used to use fixed waitForTimeout(N)
 * values (1500/2000/3000ms), which is a textbook robotic signature against
 * Meta's auth flow. All inputs here go through this so the gap between two
 * simulated clicks is always ≥1s and never the same value twice.
 */
async function jitteredWait(page: Page, baseMs: number): Promise<void> {
  const min = Math.max(1_000, Math.floor(baseMs * 0.7));
  const max = Math.max(min + 200, Math.floor(baseMs * 1.3));
  const ms = min + Math.floor(Math.random() * (max - min));
  await page.waitForTimeout(ms);
}

const META_DASHBOARD_URL = 'https://dashboard.oculus.com';
const META_LOGIN_URL = 'https://www.meta.com/login/';

export interface LoginResult {
  success: boolean;
  message: string;
  cookiesCount?: number;
  screenshotPath?: string;
  requiresManual2FA?: boolean;
}

async function waitForNavigation(page: Page, url: string, timeout = 30000): Promise<void> {
  await page.waitForURL(url, { timeout, waitUntil: 'networkidle' });
}

async function fillInput(page: Page, selector: string, value: string, label: string): Promise<void> {
  await page.waitForSelector(selector, { state: 'visible', timeout: 15000 });
  await page.fill(selector, '');
  await page.fill(selector, value);
  logger.debug(`Filled ${label}`);
}

async function clickAndWait(page: Page, selector: string, label: string): Promise<void> {
  await page.waitForSelector(selector, { state: 'visible', timeout: 10000 });
  await page.click(selector);
  logger.debug(`Clicked ${label}`);
  await page.waitForLoadState('networkidle').catch(() => {/* ignore timeout */});
}

export async function loginToMetaDashboard(): Promise<LoginResult> {
  if (!env.META_EMAIL || !env.META_PASSWORD) {
    return { success: false, message: 'META_EMAIL or META_PASSWORD not configured in .env' };
  }

  const context = await getBrowserContext();
  const page = await newPage(context);
  let screenshotPath: string | undefined;

  try {
    logger.info('Navigating to Meta Developer Dashboard...');
    await page.goto(META_DASHBOARD_URL, { waitUntil: 'networkidle' });

    const currentUrl = page.url();
    logger.info(`Current URL after navigation: ${currentUrl}`);
    screenshotPath = await takeScreenshot(page, '01_after_navigate');

    // Check if already logged in
    if (currentUrl.includes('dashboard.oculus.com') && !currentUrl.includes('login')) {
      screenshotPath = await takeScreenshot(page, 'already_logged_in');
      const cookies = await CookieManager.save(context);
      return {
        success: true,
        message: 'Already logged in',
        cookiesCount: cookies.length,
        screenshotPath,
      };
    }

    // ---- Intermediate step: developers.meta.com/horizon/authenticate/ ----
    // This page only has a 'Log in' button — click it to reach the real login form.
    if (currentUrl.includes('developers.meta.com') || currentUrl.includes('authenticate')) {
      logger.info('Detected Meta authenticate page — clicking "Log in" button...');
      const loginBtnSelectors = [
        'a:has-text("Log in")',
        'button:has-text("Log in")',
        'a:has-text("Login")',
        'button:has-text("Login")',
      ];
      let clicked = false;
      for (const sel of loginBtnSelectors) {
        try {
          const btn = await page.$(sel);
          if (btn) {
            await btn.click();
            clicked = true;
            logger.debug(`Clicked intermediate log-in button with: ${sel}`);
            break;
          }
        } catch {
          // try next
        }
      }
      if (!clicked) {
        screenshotPath = await takeScreenshot(page, 'intermediate_login_btn_not_found');
        return { success: false, message: 'Could not find "Log in" button on authenticate page', screenshotPath };
      }
      // Wait for redirect to the real login page
      await page.waitForLoadState('networkidle').catch(() => {});
      await jitteredWait(page, 2000);
      const urlAfterClick = page.url();
      logger.info(`URL after clicking Log in: ${urlAfterClick}`);
      screenshotPath = await takeScreenshot(page, '02_after_login_btn');
    }

    // ---- Intermediate step: auth.meta.com login method selection ----
    // After clicking "Log in", Meta may show a page with three options:
    //   1. Continue with Facebook
    //   2. Continue with Instagram
    //   3. Use mobile number or email   <-- we need this one
    const urlBeforeEmail = page.url();
    if (urlBeforeEmail.includes('auth.meta.com')) {
      logger.info('Detected auth.meta.com method selection page — clicking "Use mobile number or email"...');
      const methodSelectors = [
        'button:has-text("Continue with email")',
        'a:has-text("Continue with email")',
        'div:has-text("Continue with email")',
        'button:has-text("Use mobile number or email")',
        'a:has-text("Use mobile number or email")',
        'button:has-text("mobile number or email")',
        '[role="button"]:has-text("email")',
        'button:has-text("email")',
        '[data-testid*="email"]',
      ];
      let methodClicked = false;
      for (const sel of methodSelectors) {
        try {
          const btn = await page.$(sel);
          if (btn) {
            await btn.click();
            methodClicked = true;
            logger.debug(`Clicked login method selector with: ${sel}`);
            break;
          }
        } catch {
          // try next
        }
      }
      if (!methodClicked) {
        screenshotPath = await takeScreenshot(page, '02b_method_select_not_found');
        return { success: false, message: 'Could not find "Use mobile number or email" option on auth.meta.com', screenshotPath };
      }
      await page.waitForLoadState('networkidle').catch(() => {});
      await jitteredWait(page, 1500);
      screenshotPath = await takeScreenshot(page, '02b_after_method_select');
      logger.info(`URL after method selection: ${page.url()}`);
    }

    // ---- Step 1: Email ----
    logger.info('Entering email...');
    const emailSelectors = [
      'input[name="email"]',
      'input[type="email"]',
      '#email',
      'input[data-testid="royal_email"]',
      // Meta auth page uses type=text with no name/placeholder
      'input[type="text"]:visible',
    ];

    let emailFilled = false;
    for (const sel of emailSelectors) {
      try {
        await page.waitForSelector(sel, { state: 'visible', timeout: 5000 });
        await page.fill(sel, env.META_EMAIL);
        emailFilled = true;
        logger.debug(`Email filled with selector: ${sel}`);
        break;
      } catch {
        // try next selector
      }
    }

    if (!emailFilled) {
      screenshotPath = await takeScreenshot(page, '03_email_field_not_found');
      return { success: false, message: 'Could not find email input field', screenshotPath };
    }

    // Click "Next" or "Continue" after email — try both button and div[role=button]
    const emailNextSelectors = [
      'div[role="button"]:has-text("Next")',
      'button:has-text("Next")',
      'a:has-text("Next")',
      'div[role="button"]:has-text("Continue")',
      'button:has-text("Continue")',
      'button[type="submit"]',
    ];
    for (const sel of emailNextSelectors) {
      try {
        const btn = await page.$(sel);
        if (btn) {
          await btn.click();
          logger.debug(`Clicked email-next with: ${sel}`);
          break;
        }
      } catch {
        // try next
      }
    }

    await page.waitForLoadState('networkidle').catch(() => {});
    await jitteredWait(page, 2000);
    screenshotPath = await takeScreenshot(page, '04_after_email_next');

    // Meta may show email verification code page instead of password page
    // Click "Enter password instead" if present
    const enterPasswordInstead = await page.$('button:has-text("Enter password instead")') ||
      await page.$('div[role="button"]:has-text("Enter password instead")') ||
      await page.$('a:has-text("Enter password instead")');
    if (enterPasswordInstead) {
      logger.info('Detected email verification page — clicking "Enter password instead"...');
      await enterPasswordInstead.click();
      await page.waitForLoadState('networkidle').catch(() => {});
      await jitteredWait(page, 2000);
      await takeScreenshot(page, '04b_after_enter_password');
    }

    // ---- Step 2: Password ----
    logger.info('Entering password...');
    const passwordSelectors = [
      'input[type="password"]:visible',
      'input[name="pass"]',
      '#pass',
      'input[data-testid="royal_pass"]',
    ];

    let passwordFilled = false;
    for (const sel of passwordSelectors) {
      try {
        await page.waitForSelector(sel, { state: 'visible', timeout: 8000 });
        await page.fill(sel, env.META_PASSWORD);
        passwordFilled = true;
        logger.debug(`Password filled with selector: ${sel}`);
        break;
      } catch {
        // try next
      }
    }

    if (!passwordFilled) {
      screenshotPath = await takeScreenshot(page, '05_password_field_not_found');
      return { success: false, message: 'Could not find password input field', screenshotPath };
    }

    // Click login/submit
    const loginButtonSelectors = [
      'button:has-text("Log in")',
      'button:has-text("Login")',
      'button:has-text("Sign in")',
      'button:has-text("Next")',
      'div[role="button"]:has-text("Log in")',
      'button[type="submit"]',
      'button[name="login"]',
      '[data-testid="royal_login_button"]',
    ];
    for (const sel of loginButtonSelectors) {
      try {
        const btn = await page.$(sel);
        if (btn) {
          await btn.click();
          logger.debug(`Clicked login button with: ${sel}`);
          break;
        }
      } catch {
        // try next
      }
    }

    await page.waitForLoadState('networkidle').catch(() => {});
    await jitteredWait(page, 3000);
    screenshotPath = await takeScreenshot(page, '06_after_submit');

    const urlAfterLogin = page.url();
    logger.info(`URL after login attempt: ${urlAfterLogin}`);

    // ---- Step 3: 2FA detection ----
    const is2FA = await detect2FA(page);
    if (is2FA) {
      screenshotPath = await takeScreenshot(page, '07_2fa_required');
      logger.warn('2FA required - manual intervention needed');
      return {
        success: false,
        message: '2FA required. Please complete 2FA manually and call /api/auth/status to verify.',
        screenshotPath,
        requiresManual2FA: true,
      };
    }

    // ---- Step 4: Wait for dashboard ----
    logger.info('Waiting for dashboard to load...');
    try {
      await page.waitForURL(/dashboard\.oculus\.com|developers\.meta\.com\/horizon\/manage/, { timeout: 15000, waitUntil: 'networkidle' });
    } catch {
      // May have redirected elsewhere, check anyway
    }

    const finalUrl = page.url();
    logger.info(`Final URL: ${finalUrl}`);

    const isDashboard = isLoggedInDashboardUrl(finalUrl);

    if (!isDashboard) {
      screenshotPath = await takeScreenshot(page, '08_login_failed');
      return {
        success: false,
        message: `Login failed - ended up at: ${finalUrl}`,
        screenshotPath,
      };
    }

    // ---- Step 5: Save cookies ----
    screenshotPath = await takeScreenshot(page, '09_login_success');
    const cookies = await CookieManager.save(context);

    logger.info(`Login successful! Saved ${cookies.length} cookies`);
    return {
      success: true,
      message: 'Login successful',
      cookiesCount: cookies.length,
      screenshotPath,
    };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    logger.error('Login scraper error', { error: error.message });
    try {
      screenshotPath = await takeScreenshot(page, '99_login_error');
    } catch {
      // ignore screenshot errors
    }
    return {
      success: false,
      message: `Login error: ${error.message}`,
      screenshotPath,
    };
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
  }
}

async function detect2FA(page: Page): Promise<boolean> {
  const twoFAIndicators = [
    'input[name="approvals_code"]',
    'input[name="mfa_code"]',
    '#approvals_code',
    'text=Two-Factor Authentication',
    'text=Enter the code',
    'text=Confirm your identity',
    'text=Security code',
    '[data-testid="two_factor_code"]',
  ];

  for (const sel of twoFAIndicators) {
    try {
      const el = await page.$(sel);
      if (el) {
        logger.debug(`2FA indicator found: ${sel}`);
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

export async function checkLoginStatus(): Promise<{ loggedIn: boolean; url?: string }> {
  const savedCookies = CookieManager.load();
  if (!savedCookies) {
    return { loggedIn: false };
  }

  const context = await getBrowserContext(savedCookies);
  const page = await newPage(context);

  try {
    // Use developers.meta.com directly to avoid the long redirect chain from dashboard.oculus.com
    await page.goto('https://developers.meta.com/horizon/manage/', {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    // Wait a bit for any client-side redirects to settle
    await page.waitForLoadState('networkidle').catch(() => undefined);
    const url = page.url();
    const loggedIn = isLoggedInDashboardUrl(url);
    logger.info(`Login status check: ${loggedIn ? 'logged in' : 'not logged in'} (${url})`);
    return { loggedIn, url };
  } catch (err) {
    logger.error('Status check failed', { error: String(err) });
    return { loggedIn: false };
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
  }
}

function isLoggedInDashboardUrl(url: string): boolean {
  const lowerUrl = url.toLowerCase();
  const isLoginUrl =
    lowerUrl.includes('/login') ||
    lowerUrl.includes('/authenticate') ||
    lowerUrl.includes('/checkpoint');

  if (isLoginUrl) return false;

  return (
    lowerUrl.includes('dashboard.oculus.com') ||
    lowerUrl.includes('developers.meta.com/horizon/manage')
  );
}
