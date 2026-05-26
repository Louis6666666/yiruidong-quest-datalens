/**
 * Soft reset for sticky Meta SPA state.
 *
 * Pattern modeled on the operator's manual recovery workflow: when a panel
 * gets stuck (funnel attribution combobox refuses to trigger graphql,
 * "Unable to Load Content" overlay appears even though data exists,
 * combobox state mismatched after a date switch), navigate away to a
 * different analytics panel and then back. Meta's React tree fully unmounts
 * + remounts on URL path change, which clears:
 *   - cached graphql responses tied to the previous component instance
 *   - combobox / tab state held in React refs
 *   - "no data" placeholder lingering from a prior date range
 *
 * Cost: ~15-25s for the two URL navigations + their networkidle waits.
 * Cheaper than page.reload (which triggers auth re-validation and is more
 * anti-bot visible) and far cheaper than closing the browser context.
 *
 * Usage: call ONCE per stuck-state observation. Repeated resets risk wasting
 * a Meta-facing budget on weeks that genuinely have no data — caller should
 * have a max-retry of 1 and accept the second failure as real.
 */

import type { Page } from 'playwright';
import { logger } from '@config/logger';
import { getAnalyticsPanelUrl, type PanelPath, type AnalyticsDateRangeInput } from '@meta/urls';
import type { Product } from '../../types/panels';
import { env } from '@config/env';
import { recordMetaAction } from '@meta/pacing';

/**
 * Navigate `targetPanel` → detour panel → `targetPanel`. Returns when the
 * second navigation has reached domcontentloaded + networkidle (or its
 * timeout). Caller can immediately retry whatever interaction was stuck.
 */
export async function resetByNavigation(
  page: Page,
  product: Product,
  targetPanel: PanelPath,
  dateRange?: AnalyticsDateRangeInput,
): Promise<void> {
  // Pick a detour panel different from the target. Overview is the natural
  // default — every product has it, the URL is stable, and it has no
  // attribution / tab state to interact with on its own.
  const detourPanel: PanelPath = targetPanel === 'overview' ? 'user-engagement' : 'overview';
  const detourUrl = getAnalyticsPanelUrl(product.id, detourPanel, dateRange);
  const targetUrl = getAnalyticsPanelUrl(product.id, targetPanel, dateRange);

  logger.info(`[reset] ${product.id} ${targetPanel} → ${detourPanel} → ${targetPanel} (sticky-state recovery)`);

  await page.goto(detourUrl, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
  recordMetaAction('goto');
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);

  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: env.SCRAPER_TIMEOUT_MS });
  recordMetaAction('goto');
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);

  logger.info(`[reset] complete; page now on ${product.id}/${targetPanel}`);
}

/**
 * Generic "reset on explicit no-data" wrapper. Pattern shared by all panel
 * download flows:
 *   1. attempt the scrape
 *   2. if result is empty → navigation reset (funnel → overview → funnel) → retry once
 *   3. accept whatever the retry returns (success or still empty)
 *
 * Triggered ONLY by explicit no-data signals (chart returned 0 rows, no
 * download buttons rendered, etc.) — NOT by rate-limit / auth-expired /
 * page-error / maintenance, which need different recovery strategies.
 */
export async function withResetOnEmpty<T>(args: {
  page: Page;
  product: Product;
  panel: PanelPath;
  dateRange?: AnalyticsDateRangeInput;
  /** Free-form label for logs, e.g. "funnel/last-touch surface" or "revenue". */
  contextLabel: string;
  attempt: () => Promise<T>;
  isEmpty: (result: T) => boolean;
}): Promise<T> {
  const { page, product, panel, dateRange, contextLabel, attempt, isEmpty } = args;
  const first = await attempt();
  if (!isEmpty(first)) return first;

  logger.warn(`[${contextLabel}] first attempt yielded empty for ${product.id}; navigation-reset retry`);
  await resetByNavigation(page, product, panel, dateRange);

  const second = await attempt();
  if (isEmpty(second)) {
    logger.warn(`[${contextLabel}] reset retry still empty for ${product.id} — accepting as empty`);
  } else {
    logger.info(`[${contextLabel}] reset retry recovered data for ${product.id}`);
  }
  return second;
}

