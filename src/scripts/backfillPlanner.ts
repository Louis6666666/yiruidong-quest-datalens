export interface BackfillQueueEntry {
  productIds: string[];
  startDate: string;
  endDate: string;
  label: string;
}

export interface ProductDateRange {
  startDate: string;
  endDate: string;
  label?: string;
}

export interface ProductFirstBatch {
  productId: string;
  dateRanges: ProductDateRange[];
  labels: string[];
  label: string;
}

/**
 * A single tick should not try to scrape an unbounded number of weeks. Even
 * with the human-pacing waits, a 60-week batch can run several hours and is
 * far more likely to be killed mid-run by a dev-server respawn, an auth
 * timeout, or a Meta hiccup — and that exposes the partial-completion
 * failure mode the tick reconciler now guards against, but doesn't help us
 * avoid in the first place.
 *
 * Revised 2026-05-09 from 6 → 18:
 *   - 6 was conservative because we used to have 10-min inter-tick sleeps and
 *     MAX_TICKS_PER_RUN exits, so each tick was a chunky standalone "session".
 *   - Now wrapper has zero inter-tick wait. A bigger tick that stays in the
 *     same product/page much longer is more aligned with the principle of
 *     "continuous human work, no burst-idle". 18 weeks ≈ ~90 min wall time
 *     per tick at ~5 min/week, still well under the worker's 30-min auth
 *     re-validation interval (which the in-tick logic handles).
 *   - The reconciler now skips already-persisted weeks at row level via
 *     panelHasData, so re-running after a partial failure is cheap regardless
 *     of tick size.
 *
 * Override via env BACKFILL_MAX_WEEKS_PER_TICK if you really need to.
 */
const DEFAULT_MAX_WEEKS_PER_TICK = 18;
const MAX_WEEKS_PER_TICK = (() => {
  const env = process.env.BACKFILL_MAX_WEEKS_PER_TICK;
  if (!env) return DEFAULT_MAX_WEEKS_PER_TICK;
  const n = Number(env);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_WEEKS_PER_TICK;
})();

/**
 * Build the next product-first batch from a week-oriented queue.
 *
 * The legacy queue is week-first: each entry says which products need that week.
 * The crawler should run product-first/page-first, so a tick now selects the first
 * product mentioned by the queue head and gathers every queued week for that
 * product. The worker then executes product -> panel -> weeks.
 *
 * Caps the batch at MAX_WEEKS_PER_TICK weeks (oldest-first) so a single tick
 * stays under ~45 min wall time. Subsequent ticks pick up the remaining weeks.
 */
export function buildNextProductFirstBatch(queue: BackfillQueueEntry[]): ProductFirstBatch | null {
  if (!queue.length) return null;
  const productId = queue[0]?.productIds?.[0];
  if (!productId) return null;

  const ranges: ProductDateRange[] = [];
  const labels: string[] = [];
  for (const entry of queue) {
    if (!entry.productIds.includes(productId)) continue;
    ranges.push({ startDate: entry.startDate, endDate: entry.endDate, label: entry.label });
    labels.push(entry.label);
  }

  if (!ranges.length) return null;
  ranges.sort((a, b) => a.startDate.localeCompare(b.startDate));
  labels.sort();

  const cappedRanges = ranges.slice(0, MAX_WEEKS_PER_TICK);
  const cappedLabels = labels.slice(0, MAX_WEEKS_PER_TICK);
  const cap = ranges.length > MAX_WEEKS_PER_TICK
    ? ` [capped ${cappedRanges.length}/${ranges.length}]`
    : '';

  return {
    productId,
    dateRanges: cappedRanges,
    labels: cappedLabels,
    label: `product-batch ${productId} ${cappedRanges[0].startDate}..${cappedRanges[cappedRanges.length - 1].endDate} (${cappedRanges.length} weeks)${cap}`,
  };
}

/**
 * Remove a completed product batch from the legacy queue. Mixed product/week
 * entries are preserved with the completed product removed; product-only entries
 * are consumed entirely.
 */
export function removeCompletedProductFromQueue(
  queue: BackfillQueueEntry[],
  productId: string,
): BackfillQueueEntry[] {
  return queue.flatMap((entry) => {
    if (!entry.productIds.includes(productId)) return [entry];
    const remainingProducts = entry.productIds.filter(id => id !== productId);
    if (!remainingProducts.length) return [];
    return [{ ...entry, productIds: remainingProducts }];
  });
}
