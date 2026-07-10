import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

function required(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
}

function optional(key: string, defaultValue = ''): string {
  return process.env[key] ?? defaultValue;
}

export const env = {
  NODE_ENV: optional('NODE_ENV', 'development'),
  PORT: parseInt(optional('PORT', '3001'), 10),

  META_EMAIL: optional('META_EMAIL'),
  META_PASSWORD: optional('META_PASSWORD'),

  DB_PATH: optional('DB_PATH', path.resolve(process.cwd(), 'data/datalens.sqlite')),
  COOKIES_PATH: optional('COOKIES_PATH', path.resolve(process.cwd(), 'data/cookies.json')),
  SCREENSHOTS_DIR: optional('SCREENSHOTS_DIR', path.resolve(process.cwd(), 'data/screenshots')),
  SCRAPER_CAPTURE_DIR: optional('SCRAPER_CAPTURE_DIR', path.resolve(process.cwd(), 'data/captures')),
  YOUTUBE_API_KEY: optional('YOUTUBE_API_KEY'),
  YOUTUBE_OAUTH_CLIENT_ID: optional('YOUTUBE_OAUTH_CLIENT_ID'),
  YOUTUBE_OAUTH_CLIENT_SECRET: optional('YOUTUBE_OAUTH_CLIENT_SECRET'),
  YOUTUBE_OAUTH_REDIRECT_URI: optional('YOUTUBE_OAUTH_REDIRECT_URI', `http://localhost:${optional('PORT', '3001')}/api/youtube/oauth/callback`),
  TIKTOK_CLIENT_KEY: optional('TIKTOK_CLIENT_KEY'),
  TIKTOK_CLIENT_SECRET: optional('TIKTOK_CLIENT_SECRET'),
  TIKTOK_REDIRECT_URI: optional('TIKTOK_REDIRECT_URI', `http://localhost:${optional('PORT', '3001')}/api/tiktok/oauth/callback`),

  SCRAPER_HEADLESS: optional('SCRAPER_HEADLESS', 'true') === 'true',
  SCRAPER_TIMEOUT_MS: parseInt(optional('SCRAPER_TIMEOUT_MS', '60000'), 10),
  SCRAPER_PERIOD_DAYS: parseInt(optional('SCRAPER_PERIOD_DAYS', '7'), 10),
  SCRAPER_START_DATE: optional('SCRAPER_START_DATE'),
  SCRAPER_END_DATE: optional('SCRAPER_END_DATE'),
  SCRAPER_CAPTURE_DIAGNOSTICS: optional('SCRAPER_CAPTURE_DIAGNOSTICS', 'true') === 'true',
  // When true, the per-panel/week catch in scrapingWorker writes data/.debug-pause
  // and blocks until the file is deleted — letting an operator inspect the open
  // browser at the exact moment of failure. Default false so production runs
  // are unaffected.
  SCRAPER_DEBUG_PAUSE_ON_ERROR: optional('SCRAPER_DEBUG_PAUSE_ON_ERROR', 'false') === 'true',
  META_DASHBOARD_BASE_URL: optional('META_DASHBOARD_BASE_URL', 'https://dashboard.oculus.com'),
  META_DASHBOARD_PRODUCT_PATH_TEMPLATE: optional(
    'META_DASHBOARD_PRODUCT_PATH_TEMPLATE',
    '/org-product/{organization}/{productId}/{panelPath}',
  ),
} as const;
