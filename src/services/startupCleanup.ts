/**
 * Startup + periodic cleanup orchestrator.
 *
 * Runs once on backend boot to converge state that drifts during normal
 * operation (zombie collection_runs, expired user_sessions), then schedules
 * a daily re-run via setInterval. Kept tiny and side-effect-only so it can
 * be invoked from src/index.ts without ceremony.
 *
 * Why startup + daily rather than only daily:
 *   - if the backend was killed mid-scrape, the next process needs the
 *     stale `running` row reconciled BEFORE wrapper / scheduler logic
 *     consults `worker.running` to decide whether to fire a tick.
 *   - daily catches sessions that aged out + scrape rows that died between
 *     cleanups.
 */

import { logger } from '@config/logger';
import { UserSessionModel } from '@models/userSessionModel';
import { CollectionRunModel } from '@models/collectionRunModel';

const DAILY_MS = 24 * 60 * 60_000;

/** Mark collection_runs rows still `running` past the threshold as `failed`.
 *  Worker progress crashes (ts-node-dev respawn mid-scrape, host reboot) leave
 *  these rows in an inconsistent state; nothing else cleans them. Threshold
 *  is generous (2 hours) so a legitimate long product-first batch is never
 *  prematurely killed. */
function reconcileStaleCollectionRuns(thresholdMin = 120): number {
  // Use a parameterized SQL update directly via the model's underlying db so
  // we don't depend on an admin-only API path.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getDb } = require('@config/database');
  const cutoff = new Date(Date.now() - thresholdMin * 60_000).toISOString().replace('T', ' ').slice(0, 19);
  const info = getDb().prepare(
    `UPDATE collection_runs SET status = 'failed',
       completed_at = datetime('now'),
       error = COALESCE(error, '') || ' [stale-running reconciled by startup hook]'
     WHERE status = 'running' AND started_at < ?`
  ).run(cutoff);
  return info.changes as number;
}

export function runStartupCleanup(): void {
  try {
    const stale = reconcileStaleCollectionRuns(120);
    if (stale > 0) logger.info(`[startupCleanup] reconciled ${stale} stale 'running' collection_runs`);
  } catch (err) {
    logger.error('[startupCleanup] reconcileStaleCollectionRuns failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    const expired = UserSessionModel.cleanupExpired();
    if (expired > 0) logger.info(`[startupCleanup] removed ${expired} expired user_sessions`);
  } catch (err) {
    logger.error('[startupCleanup] cleanupExpiredSessions failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
  // Side note: collection_runs hard-deletion is intentionally NOT done here.
  // We keep the audit trail forever; the table is small enough.
  // Reference CollectionRunModel so the import isn't tree-shaken / linted away.
  void CollectionRunModel;
}

let dailyTimer: NodeJS.Timeout | null = null;

export function scheduleDailyCleanup(): void {
  // setInterval only — no setTimeout chain — because nothing here is
  // sensitive to drift; a few minutes either way is fine.
  if (dailyTimer) return;
  dailyTimer = setInterval(runStartupCleanup, DAILY_MS);
  // Don't keep the event loop alive solely for the timer.
  if (typeof dailyTimer.unref === 'function') dailyTimer.unref();
  logger.info('[startupCleanup] daily cleanup scheduled (24h interval)');
}

export function stopDailyCleanup(): void {
  if (dailyTimer) {
    clearInterval(dailyTimer);
    dailyTimer = null;
  }
}
