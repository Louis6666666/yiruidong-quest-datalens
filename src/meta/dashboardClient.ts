import fs from 'fs';
import path from 'path';
import type { Page, Response } from 'playwright';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { recordMetaAction } from './pacing';
import type { PanelName, Product } from '../types/panels';

const PANEL_PATHS: Record<PanelName, string> = {
  overview: 'overview',
  funnel: 'funnel',
  revenue: 'revenue',
  addon_content: 'add-on-content',
  engagement: 'user-engagement',
};

const API_URL_HINTS = [
  'graphql',
  'api',
  'ajax',
  'insights',
  'analytics',
  'metrics',
  'dashboard',
  'developer',
  'horizon',
];

export interface CapturedJsonResponse {
  url: string;
  method: string;
  status: number;
  contentType?: string;
  body: unknown;
  score: number;
  capturedAt: string;
}

export interface DashboardPanelCapture {
  productId: string;
  panel: PanelName;
  attemptedUrls: string[];
  finalUrl: string;
  captured: CapturedJsonResponse[];
  selected: CapturedJsonResponse[];
  capturePath?: string;
}

export async function captureDashboardPanel(
  page: Page,
  product: Product,
  panel: PanelName,
): Promise<DashboardPanelCapture> {
  const captured: CapturedJsonResponse[] = [];
  const attemptedUrls = buildPanelUrls(product, panel);

  const onResponse = async (response: Response) => {
    const request = response.request();
    const url = response.url();
    const contentType = response.headers()['content-type'];

    if (!shouldInspectResponse(url, contentType)) return;

    try {
      const body = await response.json();
      captured.push({
        url,
        method: request.method(),
        status: response.status(),
        contentType,
        body,
        score: scorePayload(url, body, product.id, panel),
        capturedAt: new Date().toISOString(),
      });
    } catch {
      // Not all XHR responses with JSON-ish headers are parseable by Playwright.
    }
  };

  page.on('response', onResponse);
  page.setDefaultTimeout(env.SCRAPER_TIMEOUT_MS);

  try {
    await navigateToFirstReachablePanelUrl(page, attemptedUrls);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    // Jittered post-load settle: dashboard JSON capture relies on Meta's
    // graphql / panel-data XHRs landing after networkidle. Used to be a
    // flat 3000ms wait — replace with 2200-3300ms range so the timing
    // doesn't fingerprint as a bot. ≥1s floor is safe (this is between a
    // page.goto and a state-read, no input op in between).
    const settleMs = 2200 + Math.floor(Math.random() * 1100);
    await page.waitForTimeout(settleMs);
  } finally {
    page.off('response', onResponse);
  }

  const selected = captured
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  const result: DashboardPanelCapture = {
    productId: product.id,
    panel,
    attemptedUrls,
    finalUrl: page.url(),
    captured,
    selected,
  };

  if (env.SCRAPER_CAPTURE_DIAGNOSTICS) {
    result.capturePath = saveCapture(result);
  }

  logger.info(`[${product.id}] Captured ${captured.length} JSON responses for ${panel}`, {
    selected: selected.length,
    capturePath: result.capturePath,
  });

  return result;
}

export function getSnapshotDate(): string {
  return new Date().toISOString().split('T')[0];
}

export function getPanelPath(panel: PanelName): string {
  return PANEL_PATHS[panel];
}

function buildPanelUrls(product: Product, panel: PanelName): string[] {
  const baseUrl = env.META_DASHBOARD_BASE_URL.replace(/\/+$/, '');
  const panelPath = PANEL_PATHS[panel];
  const organization = product.organization ?? '';
  const templatePath = env.META_DASHBOARD_PRODUCT_PATH_TEMPLATE
    .replace('{organization}', encodeURIComponent(organization))
    .replace('{productId}', encodeURIComponent(product.id))
    .replace('{panelPath}', encodeURIComponent(panelPath));

  const candidates = [
    `${baseUrl}${templatePath.startsWith('/') ? '' : '/'}${templatePath}`,
    `${baseUrl}/org-product/${encodeURIComponent(organization)}/${encodeURIComponent(product.id)}/${panelPath}`,
    `${baseUrl}/application/${encodeURIComponent(product.id)}/${panelPath}`,
    `${baseUrl}/developer-dashboard/app/${encodeURIComponent(product.id)}/${panelPath}`,
  ];

  return Array.from(new Set(candidates.filter(url => !url.includes('// /'))));
}

async function navigateToFirstReachablePanelUrl(page: Page, urls: string[]): Promise<void> {
  // If we're already on the panel URL, skip the goto entirely. Otherwise the
  // fallback path destroys the current page state and forces the next
  // openAnalyticsPanel into goto-mode (instead of in-page date switch),
  // doubling traffic. Today's incident: PD funnel hit fallback after each
  // failed scrape, breaking the SPA state, all subsequent months went
  // through goto which contributed to Meta tipping over.
  const current = page.url();
  if (urls.some(u => current.startsWith(u.split('?')[0]))) {
    return;
  }

  let lastError: unknown;

  for (const url of urls) {
    try {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: env.SCRAPER_TIMEOUT_MS,
      });
      recordMetaAction('goto');

      if (!isNavigationFailurePage(page.url())) {
        return;
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (lastError instanceof Error) throw lastError;
  throw new Error(`Could not navigate to dashboard panel. Tried: ${urls.join(', ')}`);
}

function shouldInspectResponse(url: string, contentType?: string): boolean {
  const lowerUrl = url.toLowerCase();
  const lowerContentType = contentType?.toLowerCase() ?? '';

  return (
    lowerContentType.includes('json') ||
    API_URL_HINTS.some(hint => lowerUrl.includes(hint))
  );
}

function scorePayload(url: string, body: unknown, productId: string, panel: PanelName): number {
  const sample = compactForSearch(body).toLowerCase();
  const lowerUrl = url.toLowerCase();
  let score = 0;

  if (lowerUrl.includes(productId.toLowerCase())) score += 5;
  if (sample.includes(productId.toLowerCase())) score += 5;
  if (lowerUrl.includes(panel.toLowerCase())) score += 4;
  if (sample.includes(panel.toLowerCase())) score += 4;

  for (const hint of getPanelHints(panel)) {
    if (lowerUrl.includes(hint)) score += 2;
    if (sample.includes(hint)) score += 2;
  }

  return score;
}

function getPanelHints(panel: PanelName): string[] {
  switch (panel) {
    case 'overview':
      return ['install', 'active', 'rating', 'country', 'overview'];
    case 'funnel':
      return ['reach', 'click', 'conversion', 'wishlist', 'funnel'];
    case 'revenue':
      return ['revenue', 'entitlement', 'refund', 'purchase'];
    case 'addon_content':
      return ['addon', 'add-on', 'content', 'arpu', 'arppu', 'bundle'];
    case 'engagement':
      return ['engagement', 'retention', 'active', 'session', 'time_spent'];
  }
}

function compactForSearch(value: unknown): string {
  try {
    return JSON.stringify(value).slice(0, 250_000);
  } catch {
    return '';
  }
}

function saveCapture(capture: DashboardPanelCapture): string {
  fs.mkdirSync(env.SCRAPER_CAPTURE_DIR, { recursive: true });
  const filename = `${capture.productId}_${capture.panel}_${Date.now()}.json`;
  const filepath = path.join(env.SCRAPER_CAPTURE_DIR, filename);
  fs.writeFileSync(filepath, JSON.stringify(capture, null, 2), 'utf8');
  return filepath;
}

function isNavigationFailurePage(url: string): boolean {
  const lowerUrl = url.toLowerCase();
  return lowerUrl.includes('/login') || lowerUrl.includes('/not-found') || lowerUrl.includes('/error');
}
