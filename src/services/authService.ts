import { logger } from '@config/logger';
import { AuthSessionModel } from '@models/authSessionModel';
import { loginToMetaDashboard, checkLoginStatus, LoginResult } from '@scraper/loginScraper';
import { CookieManager } from '@scraper/cookieManager';

export interface AuthStatusResult {
  loggedIn: boolean;
  lastCheck?: string;
  expiresAt?: string;
  cookiesCount?: number;
  message: string;
}

export const AuthService = {
  async triggerLogin(): Promise<LoginResult> {
    logger.info('Login attempt starting...');

    try {
      const result = await loginToMetaDashboard();
      if (result.success) {
        logger.info('Login succeeded');
      } else {
        logger.warn(`Login failed: ${result.message}`);
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Login error: ${msg}`);
      throw err;
    }
  },

  async getStatus(): Promise<AuthStatusResult> {
    const session = AuthSessionModel.getLatest();

    if (!session) {
      return { loggedIn: false, message: 'No session found. Please login first.' };
    }

    // Re-validate if last check was >30 minutes ago
    const lastCheck = session.last_check ? new Date(session.last_check) : null;
    const shouldRevalidate =
      !lastCheck || Date.now() - lastCheck.getTime() > 30 * 60 * 1000;

    if (shouldRevalidate) {
      logger.info('Re-validating session with live check...');
      const { loggedIn } = await checkLoginStatus();
      AuthSessionModel.markChecked(session.id, loggedIn);
      const cookies = CookieManager.load();
      return {
        loggedIn,
        lastCheck: new Date().toISOString(),
        expiresAt: session.expires_at ?? undefined,
        cookiesCount: cookies?.length,
        message: loggedIn ? 'Session valid' : 'Session expired or invalid',
      };
    }

    const cookies = CookieManager.load();
    return {
      loggedIn: session.logged_in === 1,
      lastCheck: session.last_check ?? undefined,
      expiresAt: session.expires_at ?? undefined,
      cookiesCount: cookies?.length,
      message: session.logged_in === 1 ? 'Session valid (cached)' : 'Not logged in',
    };
  },
};
