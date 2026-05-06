import type { Page } from 'playwright';
import { logger } from '@config/logger';
import { getCooldownState } from './pacing';

/**
 * Thrown when Meta returns a rate-limit response (e.g. GraphQL error 1675004,
 * "Too many requests", or an empty analytics page that suggests throttling).
 */
export class RateLimitError extends Error {
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

const RATE_LIMIT_PATTERNS: RegExp[] = [
  /1675004/,
  /rate[\s-]?limit/i,
  /too many requests/i,
  /try again (?:in a moment|later)/i,
  /you('?| ha)ve been temporarily/i,
];

/**
 * Inspect the current page for Meta rate-limit indicators.
 * Returns a RateLimitError if found, otherwise null.
 *
 * Detection sources (in order of reliability):
 *   1. Visible page text containing known throttle phrases or error code.
 *   2. Absence of expected analytics scaffolding after a load (caller decides).
 */
export async function detectRateLimit(page: Page): Promise<RateLimitError | null> {
  try {
    const text = await page.evaluate(() => document.body?.innerText ?? '');
    if (!text) return null;

    for (const pattern of RATE_LIMIT_PATTERNS) {
      const match = text.match(pattern);
      if (match) {
        return new RateLimitError(`Meta rate limit detected: "${match[0]}"`);
      }
    }
  } catch {
    // Page may have navigated away or been closed; skip detection.
  }
  return null;
}

export interface RetryOptions {
  /** Maximum number of attempts (including the initial one). Defaults to 3. */
  maxAttempts?: number;
  /** Base delay between attempts (doubled each retry). Defaults to 5 minutes. */
  baseDelayMs?: number;
  /** Maximum delay between attempts. Defaults to 30 minutes. */
  maxDelayMs?: number;
  /** Hook called before each backoff sleep. */
  onRetry?: (attempt: number, delayMs: number, err: RateLimitError) => void;
}

/**
 * Run `fn`; if it throws RateLimitError, sleep with exponential backoff and retry.
 * Other errors are re-thrown immediately. Returns the result of `fn` once successful.
 */
export async function withRateLimitRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  // Conservative defaults: a real human getting throttled would walk away for
  // 10+ minutes, not 5. Cap at 1h so retries don't span multiple business hours.
  const baseDelayMs = opts.baseDelayMs ?? 10 * 60_000;
  const maxDelayMs = opts.maxDelayMs ?? 60 * 60_000;

  let lastErr: RateLimitError | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof RateLimitError)) throw err;
      lastErr = err;
      if (attempt === maxAttempts) break;

      const exp = baseDelayMs * Math.pow(2, attempt - 1);
      // If a global cooldown has been engaged, retrying before it expires
      // just bounces off `assertNotCoolingDown()` and burns an attempt.
      // Floor the backoff to whatever's left on the cooldown clock (plus a
      // small buffer so the retry lands after the cooldown clears).
      const cd = getCooldownState();
      const cooldownFloor = cd.active ? cd.remainingMs + 5_000 : 0;
      const planned = Math.max(err.retryAfterMs ?? exp, cooldownFloor);
      const delayMs = Math.min(planned, maxDelayMs);
      logger.warn(`[ratelimit] attempt ${attempt}/${maxAttempts} hit rate limit; backing off ${Math.round(delayMs / 1000)}s${cd.active ? ` (cooldown floor ${Math.round(cooldownFloor / 1000)}s)` : ''} — ${err.message}`);
      opts.onRetry?.(attempt, delayMs, err);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  throw lastErr ?? new RateLimitError('Rate limit retry exhausted with no error captured');
}
