/**
 * Lifecycle orchestrator — single product × all historical weeks (and months).
 *
 * Skeleton placeholder. CLI-only, dev state, no frontend exposure. Replaces
 * the Hermes-era src/scripts/backfill-tick.ts + src/workers/fullBackfill.ts
 * once it's debugged.
 *
 * Failure policy is the opposite of weekly: anomaly = pause + preserve scene
 * + wait for operator; do NOT auto-retry. Memory `feedback_anomaly_stop_preserve_report`.
 */

export interface LifecycleOptions {
  productId: string;
  startDate: string;
  endDate: string;
  /** Optional override; otherwise iterate week-Mondays from startDate to endDate. */
  granularity?: 'weekly' | 'monthly' | 'mixed';
}

export async function runLifecycle(opts: LifecycleOptions): Promise<void> {
  throw new Error(
    `lifecycle/orchestrator: not yet implemented (would backfill ${opts.productId} ${opts.startDate}..${opts.endDate})`,
  );
}
