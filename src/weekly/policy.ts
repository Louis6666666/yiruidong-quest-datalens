/**
 * Weekly failure policy.
 *
 * The pageState classifier in @meta/pageState is intentionally policy-free —
 * it returns a kind, this file decides what to do with it.
 *
 * Current semantics (matching production scrapingWorker behavior pre-2026-05-19):
 *   - PageUnavailableError (no_data / page_error / maintenance) → soft-skip
 *     this panel, continue to next panel
 *   - RateLimitError                                            → halt remaining
 *     panels for this product, but DO NOT halt the rest of the product loop
 *     (per 2026-05-18 fix: single-product cooldown must not block batch)
 *   - Other errors                                              → log + skip panel
 *
 * P0 fix landed concurrently in @meta/pageState — the bare `no data available`
 * regex now requires a short body so it only trips on full-overlay states,
 * not on per-widget placeholder text. See 2026-05-20 audit findings for the
 * 11/12 overview regression that motivated it.
 */

export type WeeklyFailureAction = 'soft-skip-panel' | 'halt-product' | 'halt-batch';

export function decideFailureAction(err: unknown): WeeklyFailureAction {
  if (!(err instanceof Error)) return 'soft-skip-panel';
  // Conservative: only RateLimitError stops the product cleanly.
  // Anything else (PageUnavailable / network / timeout / unknown) → skip and
  // try the next panel; per-panel failures should not cascade.
  if (err.name === 'RateLimitError') return 'halt-product';
  return 'soft-skip-panel';
}
