/**
 * sqliteBackup — daily hot-backup of data/datalens.sqlite.
 *
 * Uses better-sqlite3's online backup API (built on SQLite's BACKUP API),
 * so it's safe to run while the dev/prod backend is reading and writing.
 * Each run produces `data/backups/datalens-YYYYMMDD.sqlite`. Retention is
 * 30 days — older files are deleted automatically.
 *
 * Restoration: stop backend, copy chosen backup over data/datalens.sqlite,
 * start backend. See docs/admin-recovery.md.
 */

import * as fs from 'fs';
import * as path from 'path';
import { logger } from '@config/logger';
import { getDb } from '@config/database';

const BACKUP_DIR = path.resolve(process.cwd(), 'data', 'backups');
const RETENTION_DAYS = 30;
const DAILY_MS = 24 * 60 * 60_000;

function isoDateStamp(d = new Date()): string {
  // YYYYMMDD using local date — matches the operator's mental model when
  // they list files. UTC would be more "correct" but more confusing here.
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

export async function backupNow(): Promise<string | null> {
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const target = path.join(BACKUP_DIR, `datalens-${isoDateStamp()}.sqlite`);
    // better-sqlite3 backup() is async — returns a promise that resolves when
    // the backup file has been fully written, including any pages dirtied by
    // concurrent writers during the copy.
    const db = getDb();
    // The .backup typing exists at runtime; cast through unknown so the
    // strict tsc config doesn't complain when @types lag.
    await (db as unknown as { backup: (p: string) => Promise<unknown> }).backup(target);
    const stat = fs.statSync(target);
    logger.info('[sqliteBackup] backup written', { target, sizeMB: +(stat.size / (1024 * 1024)).toFixed(2) });
    return target;
  } catch (err) {
    logger.error('[sqliteBackup] backup failed', {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function pruneOldBackups(): number {
  if (!fs.existsSync(BACKUP_DIR)) return 0;
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60_000;
  let removed = 0;
  for (const file of fs.readdirSync(BACKUP_DIR)) {
    if (!file.startsWith('datalens-') || !file.endsWith('.sqlite')) continue;
    const full = path.join(BACKUP_DIR, file);
    try {
      const stat = fs.statSync(full);
      if (stat.mtimeMs < cutoff) {
        fs.unlinkSync(full);
        removed += 1;
      }
    } catch (err) {
      logger.warn('[sqliteBackup] prune skip', {
        file,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (removed > 0) logger.info(`[sqliteBackup] pruned ${removed} backup(s) older than ${RETENTION_DAYS}d`);
  return removed;
}

let dailyTimer: NodeJS.Timeout | null = null;

export function scheduleDailyBackup(): void {
  if (dailyTimer) return;
  // Fire-and-forget — backupNow logs its own outcome.
  dailyTimer = setInterval(() => {
    void backupNow().then(() => pruneOldBackups());
  }, DAILY_MS);
  if (typeof dailyTimer.unref === 'function') dailyTimer.unref();
  logger.info('[sqliteBackup] daily backup scheduled (24h interval)');
}

export function stopDailyBackup(): void {
  if (dailyTimer) {
    clearInterval(dailyTimer);
    dailyTimer = null;
  }
}
