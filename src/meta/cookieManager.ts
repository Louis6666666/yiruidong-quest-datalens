import fs from 'fs';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { AuthSessionModel } from '@models/authSessionModel';
import type { BrowserContext } from 'playwright';

export type PlaywrightCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
};

export const CookieManager = {
  async save(context: BrowserContext): Promise<PlaywrightCookie[]> {
    const cookies = await context.cookies();
    const json = JSON.stringify(cookies, null, 2);
    fs.writeFileSync(env.COOKIES_PATH, json, 'utf8');
    AuthSessionModel.upsert({
      cookies: json,
      logged_in: true,
      expires_at: CookieManager.getExpiry(cookies as PlaywrightCookie[]),
    });
    logger.info(`Saved ${cookies.length} cookies to ${env.COOKIES_PATH}`);
    return cookies as PlaywrightCookie[];
  },

  load(): PlaywrightCookie[] | null {
    // Prefer the cookie file over the DB cache. `import-chrome-cookies.ts` and
    // ad-hoc rotations write to the file only, so DB-first would return stale
    // cookies after a manual refresh and silently break the next scrape.
    if (fs.existsSync(env.COOKIES_PATH)) {
      try {
        const cookies = JSON.parse(fs.readFileSync(env.COOKIES_PATH, 'utf8')) as PlaywrightCookie[];
        if (CookieManager.isValid(cookies)) return cookies;
      } catch {
        // fall through to DB fallback
      }
    }
    const session = AuthSessionModel.getLatest();
    if (session?.cookies) {
      try {
        const cookies = JSON.parse(session.cookies) as PlaywrightCookie[];
        if (CookieManager.isValid(cookies)) return cookies;
      } catch {
        // ignore
      }
    }
    return null;
  },

  isValid(cookies: PlaywrightCookie[]): boolean {
    if (!cookies || cookies.length === 0) return false;
    const now = Date.now() / 1000;
    // Check if Meta-domain cookies exist and at least one is not expired
    const metaCookies = cookies.filter(
      c => c.domain.includes('meta.com') || c.domain.includes('oculus.com') || c.domain.includes('facebook.com'),
    );
    if (metaCookies.length === 0) return false;
    // Valid if any Meta cookie is a session cookie or has a future expiry
    return metaCookies.some(c => c.expires === -1 || c.expires > now);
  },

  getExpiry(cookies: PlaywrightCookie[]): string | undefined {
    const expiries = cookies
      .map(c => c.expires)
      .filter(e => e > 0)
      .sort((a, b) => a - b);
    if (expiries.length === 0) return undefined;
    return new Date(expiries[0] * 1000).toISOString();
  },

  clear(): void {
    if (fs.existsSync(env.COOKIES_PATH)) {
      fs.unlinkSync(env.COOKIES_PATH);
    }
    const session = AuthSessionModel.getLatest();
    if (session) {
      AuthSessionModel.markChecked(session.id, false);
    }
    logger.info('Cookies cleared');
  },
};
