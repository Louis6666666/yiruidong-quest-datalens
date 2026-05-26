import * as fs from 'fs';
import * as path from 'path';
import { env } from '@config/env';
import { logger } from '@config/logger';

const PAUSE_FILE = path.resolve(process.cwd(), 'data/.debug-pause');
const POLL_INTERVAL_MS = 1000;

export interface DebugPauseContext {
  reason: string;
  productId?: string;
  productName?: string;
  panel?: string;
  attribution?: string;
  snapshotDate?: string;
  startDate?: string;
  endDate?: string;
  periodDays?: number;
  pageUrl?: string;
  errorMessage?: string;
}

/**
 * Hold the worker open at the moment of a panel/week failure so an operator
 * can inspect the live browser. No-op unless SCRAPER_DEBUG_PAUSE_ON_ERROR=true.
 *
 * Behaviour when enabled:
 *   1. Writes `data/.debug-pause` (JSON) describing the error context.
 *   2. Logs an attention-grabbing line to stderr.
 *   3. Polls every second; resumes when the file is deleted.
 *
 * To resume:  rm data/.debug-pause
 * To abort:   kill the backend process (launchd will restart it).
 *
 * The page/context are not closed during the pause — Playwright keeps the
 * browser alive as long as the Node process is.
 */
export async function pauseOnErrorIfEnabled(ctx: DebugPauseContext): Promise<void> {
  if (!env.SCRAPER_DEBUG_PAUSE_ON_ERROR) return;

  const payload = {
    pausedAt: new Date().toISOString(),
    ...ctx,
    instruction: `Inspect the open browser. To resume: rm ${PAUSE_FILE}`,
  };

  try {
    fs.mkdirSync(path.dirname(PAUSE_FILE), { recursive: true });
    fs.writeFileSync(PAUSE_FILE, JSON.stringify(payload, null, 2));
  } catch (err) {
    logger.error('[debugPause] failed to write pause file', { err: err instanceof Error ? err.message : err });
    return;
  }

  logger.error('=== SCRAPER PAUSED FOR DEBUG ===');
  logger.error(JSON.stringify(payload, null, 2));
  logger.error(`Resume with: rm ${PAUSE_FILE}`);

  while (fs.existsSync(PAUSE_FILE)) {
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  logger.info('[debugPause] pause file removed; scraper continuing');
}
