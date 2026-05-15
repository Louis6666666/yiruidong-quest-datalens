/**
 * Centralized Meta dashboard page-state classifier.
 *
 * Replaces the scattered per-site checks (rateLimit.ts patterns + openAnalyticsPanel
 * empty-page heuristic + per-panel "expected CSV not found" handlers) with one
 * function that returns an explicit category. Callers decide what to do based
 * on the kind:
 *   - 'ok'             → proceed
 *   - 'rate_limited'   → engage cooldown, throw RateLimitError
 *   - 'auth_expired'   → halt long task, alert operator
 *   - 'no_data'        → fast-skip this unit (don't wait 60s for elements that
 *                        will never appear), let escalation logic move on
 *   - 'page_error'     → same as no_data; Meta is showing a generic error and
 *                        the elements we'd click won't be there
 *   - 'maintenance'    → wait + retry later (longer cooldown)
 *
 * The classification runs in <500ms (single page.evaluate). Replaces 60s of
 * waiting on locators that don't exist when the page is in any of the bad
 * states above.
 *
 * To extend: add a new entry to PATTERNS with the substring/regex and the
 * kind it maps to. First match wins.
 */
import type { Page } from 'playwright';
import { logger } from '@config/logger';

export type PageStateKind =
  | 'ok'
  | 'rate_limited'
  | 'auth_expired'
  | 'no_data'
  | 'page_error'
  | 'maintenance';

export interface PageState {
  kind: PageStateKind;
  /** The matched signal (text or rule name) — for logging. */
  signal?: string;
}

/**
 * Pattern → kind mapping. Order matters: first match wins. More specific
 * patterns should come first; broader patterns last.
 */
const PATTERNS: Array<{ kind: PageStateKind; pattern: RegExp; note?: string }> = [
  // ── Rate limiting (most specific signals first) ──
  // Bare `\b429\b` was originally here as a catch-all but it false-positived
  // on monthly funnel pages where 429 legitimately appeared as a metric value
  // (e.g. an event count). 2026-05-15: removed. Real Meta rate-limit text
  // (1675004 GraphQL code, "temporarily blocked", "too many requests",
  // "try again later", "rate limit") is matched by the rules below; HTTP-level
  // 429s still come through the network listener path in detectRateLimit.
  { kind: 'rate_limited', pattern: /1675004/, note: 'Meta GraphQL rate-limit error code' },
  { kind: 'rate_limited', pattern: /you('?| ha)ve been temporarily/i, note: 'temporarily blocked splash' },
  { kind: 'rate_limited', pattern: /too many requests/i },
  { kind: 'rate_limited', pattern: /try again (?:in a moment|later)/i },
  { kind: 'rate_limited', pattern: /\b429\s+(?:too\s+many|rate[\s-]?limit|response|status|error)/i, note: '429 with HTTP-status context' },
  { kind: 'rate_limited', pattern: /rate[\s-]?limit/i },

  // ── Auth expiry / forced re-login ──
  { kind: 'auth_expired', pattern: /sign in to continue/i },
  { kind: 'auth_expired', pattern: /please log in/i },
  { kind: 'auth_expired', pattern: /session (?:has )?expired/i },

  // ── Missing data / page-level errors ──
  // The biggest miss prior to 2026-05-13: "Unable to Load Content" overlay,
  // shown when Meta has no data for (product, panel, date) but the page itself
  // loads. Without this, the scraper waits 60s on each locator click → ~18min
  // wasted per dead unit.
  { kind: 'no_data', pattern: /Unable to Load Content/i, note: 'Meta no-data overlay' },
  { kind: 'no_data', pattern: /Check your URL and try again/i },
  { kind: 'no_data', pattern: /no data (?:available|to display)/i },

  // Generic page errors. We treat these the same as no_data — the elements
  // we'd click won't be there either way, so fast-skip rather than wait.
  // Bare `\b404\b` was removed for the same false-positive reason as 429:
  // funnel pages can legitimately show "404" as a metric value. Real 404
  // status surfaces via "page not found" text or HTTP status code.
  { kind: 'page_error', pattern: /page not found/i, note: '404 page' },
  { kind: 'page_error', pattern: /\b404\s+(?:not\s+found|error|status|response)/i, note: '404 with status context' },
  { kind: 'page_error', pattern: /you don'?t have permission/i, note: 'permission denied' },
  { kind: 'page_error', pattern: /access denied/i },
  { kind: 'page_error', pattern: /forbidden/i },
  { kind: 'page_error', pattern: /something went wrong/i, note: 'generic Meta error' },
  { kind: 'page_error', pattern: /an error occurred/i },

  // ── Maintenance ──
  { kind: 'maintenance', pattern: /under maintenance/i },
  { kind: 'maintenance', pattern: /scheduled (?:maintenance|downtime)/i },
];

/**
 * Inspect the current page for known states. Returns 'ok' when no signals match.
 * Safe to call after page.goto + networkidle, after setAnalyticsDateRange, and
 * after setFunnelAttribution — should be cheap (~100-300ms).
 *
 * Reads body innerText (limited to first 5000 chars to keep evaluate cheap).
 * Plus checks page URL for redirect-to-login signals.
 */
export async function classifyPageState(page: Page): Promise<PageState> {
  // URL-level checks first (cheaper, no DOM evaluation).
  const url = page.url();
  if (/auth\.meta\.com|facebook\.com\/login|m\.facebook\.com\/login/.test(url)) {
    return { kind: 'auth_expired', signal: `redirected to ${new URL(url).hostname}` };
  }

  // DOM text scan.
  let text = '';
  try {
    text = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 5000));
  } catch {
    // Page closed/navigating — caller will handle on next op.
    return { kind: 'ok' };
  }

  if (!text) return { kind: 'ok' };

  for (const rule of PATTERNS) {
    const match = text.match(rule.pattern);
    if (match) {
      return { kind: rule.kind, signal: `${rule.note ?? rule.pattern.source}: "${match[0]}"` };
    }
  }

  return { kind: 'ok' };
}

/**
 * Fast-fail error for non-recoverable page states. Different from RateLimitError
 * because the recovery path is different (no cooldown, just escalate to next
 * unit / attribution / panel).
 */
export class PageUnavailableError extends Error {
  readonly state: PageState;
  constructor(state: PageState) {
    super(`Meta page unavailable [${state.kind}]: ${state.signal ?? 'unknown signal'}`);
    this.name = 'PageUnavailableError';
    this.state = state;
  }
}

/**
 * Inspect + classify; if non-ok, throw the appropriate error class so the
 * caller can fast-fail. Convenience wrapper for the common pattern.
 */
export async function assertPageHealthy(page: Page, context: string): Promise<void> {
  const state = await classifyPageState(page);
  if (state.kind === 'ok') return;
  // Lazy import RateLimitError to avoid circular dep.
  const { RateLimitError } = await import('./rateLimit');
  if (state.kind === 'rate_limited') {
    logger.warn(`[pageState] ${context}: rate-limited — ${state.signal}`);
    throw new RateLimitError(`Meta rate limit detected at ${context}: ${state.signal}`);
  }
  // auth_expired / no_data / page_error / maintenance all map to PageUnavailableError.
  // Caller decides whether to escalate or pause based on err.state.kind.
  logger.warn(`[pageState] ${context}: ${state.kind} — ${state.signal}`);
  throw new PageUnavailableError(state);
}
