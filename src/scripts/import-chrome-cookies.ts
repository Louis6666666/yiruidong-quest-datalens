import fs from 'fs';
import path from 'path';
import chromeCookies from 'chrome-cookies-secure';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { AuthSessionModel } from '@models/authSessionModel';
import { closeDb } from '@config/database';
import { CookieManager, type PlaywrightCookie } from '@scraper/cookieManager';

type ChromePuppeteerCookie = {
  name: string;
  value: string;
  expires?: number;
  domain: string;
  path: string;
  HttpOnly?: boolean;
  Secure?: boolean;
};

const DEFAULT_PROFILE = process.env.CHROME_PROFILE || 'Default';
const COOKIE_URLS = [
  'https://developers.meta.com/',
  'https://dashboard.oculus.com/',
  'https://auth.oculus.com/',
  'https://auth.meta.com/',
  'https://www.meta.com/',
  'https://www.facebook.com/',
];

async function main() {
  const cookies = await importChromeCookies(DEFAULT_PROFILE);

  if (cookies.length === 0) {
    throw new Error(`No Meta/Oculus/Facebook cookies found in Chrome profile "${DEFAULT_PROFILE}".`);
  }

  if (!CookieManager.isValid(cookies)) {
    throw new Error(`Imported ${cookies.length} cookies, but none look like a valid Meta dashboard session.`);
  }

  fs.mkdirSync(path.dirname(env.COOKIES_PATH), { recursive: true });
  const json = JSON.stringify(cookies, null, 2);
  fs.writeFileSync(env.COOKIES_PATH, json, 'utf8');

  AuthSessionModel.upsert({
    cookies: json,
    logged_in: true,
    expires_at: CookieManager.getExpiry(cookies),
  });

  logger.info(`Imported ${cookies.length} cookies from Chrome profile "${DEFAULT_PROFILE}".`);
  logger.info(`Saved cookies to ${env.COOKIES_PATH}.`);
}

async function importChromeCookies(profile: string): Promise<PlaywrightCookie[]> {
  const merged = new Map<string, PlaywrightCookie>();

  for (const url of COOKIE_URLS) {
    const cookies = await chromeCookies.getCookiesPromised(url, 'puppeteer', profile) as ChromePuppeteerCookie[];
    for (const cookie of cookies) {
      const normalized = normalizeCookie(cookie);
      merged.set(`${normalized.domain}|${normalized.path}|${normalized.name}`, normalized);
    }
  }

  return Array.from(merged.values()).sort((a, b) => a.domain.localeCompare(b.domain));
}

function normalizeCookie(cookie: ChromePuppeteerCookie): PlaywrightCookie {
  const expires = normalizeExpires(cookie.expires);

  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || '/',
    expires,
    httpOnly: Boolean(cookie.HttpOnly),
    secure: Boolean(cookie.Secure),
  };
}

function normalizeExpires(expires: number | undefined): number {
  if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0) {
    return -1;
  }

  const maxDateSeconds = 8_640_000_000_000 / 1000;
  if (expires > maxDateSeconds) {
    return -1;
  }

  return expires;
}

main()
  .catch(err => {
    logger.error('Chrome cookie import failed', { message: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  })
  .finally(() => {
    closeDb();
  });
