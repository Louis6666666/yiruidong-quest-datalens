/**
 * Backfill progress heartbeat.
 *
 * The wrapper (Hermes / cron) needs a way to ask "is the worker still alive
 * and where is it?" without scraping logs. We write a tiny JSON file at key
 * transitions inside `runForProductDateRanges`. A heartbeat consumer can
 * stat the file's mtime to detect stalls and read the body to know which
 * (product, panel, week) is in flight.
 *
 * Atomicity: write to .tmp + rename, never partial-flush in place.
 */

import * as fs from 'fs';
import * as path from 'path';
import { logger } from '@config/logger';

const DEFAULT_PATH = path.resolve(process.cwd(), 'data/backfill_progress.json');
const PROGRESS_PATH = process.env.BACKFILL_PROGRESS_PATH ?? DEFAULT_PATH;

export interface BackfillProgress {
  updated_at: string;
  stage: 'idle' | 'starting' | 'scraping' | 'completed' | 'aborted';
  run_id?: string;
  product_id?: string;
  product_name?: string;
  panel?: string;
  panel_progress?: string;
  week?: { startDate: string; endDate: string };
  week_progress?: string;
  last_success?: { panel: string; week: string; at: string };
  last_error?: { panel: string; week: string; msg: string; at: string };
  message?: string;
}

let current: BackfillProgress = { updated_at: new Date().toISOString(), stage: 'idle' };

function flush(): void {
  try {
    const dir = path.dirname(PROGRESS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${PROGRESS_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + '\n');
    fs.renameSync(tmp, PROGRESS_PATH);
  } catch (err) {
    logger.warn(`[backfillProgress] failed to write ${PROGRESS_PATH}: ${(err as Error).message}`);
  }
}

export function updateProgress(patch: Partial<BackfillProgress>): void {
  current = { ...current, ...patch, updated_at: new Date().toISOString() };
  flush();
}

export function recordSuccess(panel: string, week: string): void {
  current = {
    ...current,
    updated_at: new Date().toISOString(),
    last_success: { panel, week, at: new Date().toISOString() },
  };
  flush();
}

export function recordError(panel: string, week: string, msg: string): void {
  current = {
    ...current,
    updated_at: new Date().toISOString(),
    last_error: { panel, week, msg, at: new Date().toISOString() },
  };
  flush();
}

export function resetProgress(stage: BackfillProgress['stage'] = 'idle'): void {
  current = { updated_at: new Date().toISOString(), stage };
  flush();
}
