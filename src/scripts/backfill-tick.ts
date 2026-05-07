/**
 * backfill-tick.ts — single tick of the autonomous historical backfill.
 *
 * Designed to be invoked by an external scheduler (Hermes cron, system cron,
 * launchd) every 25–30 minutes. Each invocation does AT MOST one week of
 * scraping for the products listed in that queue entry, then exits.
 *
 * State files (under ./data, paths overridable via env):
 *   backfill_queue.json — FIFO of remaining weeks; each entry:
 *     { productIds: string[], startDate: 'YYYY-MM-DD', endDate: 'YYYY-MM-DD', label: string }
 *   backfill_state.json — bookkeeping:
 *     { started_at, last_tick_at, completed: [...], failures: { [label]: count }, consecutive_skip_count }
 *
 * Exit codes (used by cron wrapper to decide whether to keep going / alert):
 *   0  EXIT_DONE       — one week processed successfully (queue advanced)
 *   2  EXIT_SKIPPED    — backend not ready, cooldown active, or run-in-progress
 *   3  EXIT_FAILED     — week attempted but failed; entry left at queue head
 *   4  EXIT_EMPTY      — queue is empty; nothing to do (caller should stop firing)
 *   5  EXIT_GIVE_UP    — same week failed >= MAX_FAILURES_PER_LABEL; needs human
 *   1  EXIT_ERROR      — unexpected runtime error (bug, fs failure, etc.)
 *
 * Env (all optional):
 *   API_BASE                  default http://localhost:4001
 *   BACKFILL_QUEUE_PATH       default ./data/backfill_queue.json
 *   BACKFILL_STATE_PATH       default ./data/backfill_state.json
 *   BACKFILL_RUN_TIMEOUT_MS   default 1_800_000 (30 min — single week)
 *   MAX_FAILURES_PER_LABEL    default 3
 */

import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import { buildNextProductFirstBatch } from './backfillPlanner';
import { getDb } from '@config/database';
import { PANEL_MATRIX } from '../workers/productPanelMatrix';
import type { ProductType } from '../types/panels';

const EXIT_DONE = 0;
const EXIT_ERROR = 1;
const EXIT_SKIPPED = 2;
const EXIT_FAILED = 3;
const EXIT_EMPTY = 4;
const EXIT_GIVE_UP = 5;

const API_BASE = process.env.API_BASE ?? 'http://localhost:4001';
const QUEUE_PATH = process.env.BACKFILL_QUEUE_PATH
  ?? path.resolve(process.cwd(), 'data/backfill_queue.json');
const STATE_PATH = process.env.BACKFILL_STATE_PATH
  ?? path.resolve(process.cwd(), 'data/backfill_state.json');
const RUN_TIMEOUT_MS = Number(process.env.BACKFILL_RUN_TIMEOUT_MS ?? 30 * 60_000);
const MAX_FAILURES_PER_LABEL = Number(process.env.MAX_FAILURES_PER_LABEL ?? 3);

interface QueueEntry {
  productIds: string[];
  startDate: string;
  endDate: string;
  label: string;
}

interface CompletedEntry extends QueueEntry {
  completedAt: string;
  durationMs: number;
}

interface BackfillState {
  started_at: string | null;
  last_tick_at: string | null;
  completed: CompletedEntry[];
  failures: Record<string, number>;
  consecutive_skip_count: number;
}

function log(msg: string, extra?: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  const tail = extra ? ' ' + JSON.stringify(extra) : '';
  process.stdout.write(`[${ts}] [backfill-tick] ${msg}${tail}\n`);
}

function readJson<T>(p: string): T {
  return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
}

function writeJson(p: string, data: unknown): void {
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, p);
}

function loadQueue(): QueueEntry[] {
  if (!fs.existsSync(QUEUE_PATH)) return [];
  return readJson<QueueEntry[]>(QUEUE_PATH);
}

function getProductType(productId: string): ProductType | null {
  try {
    const db = getDb();
    const row = db.prepare('SELECT product_type FROM products WHERE id = ?').get(productId) as
      | { product_type: ProductType }
      | undefined;
    return row?.product_type ?? null;
  } catch (err) {
    log('failed to read product_type', { productId, error: (err as Error).message });
    return null;
  }
}

/**
 * Is every applicable panel for this product type populated in the DB for the
 * given snapshot_date? "Populated" means at least one row exists in the
 * corresponding panel_* table. The empty-CSV guard in persister.ts prevents
 * all-zero rows from landing, so row-existence is sufficient — we don't need
 * to re-check totals here.
 */
const PARTIAL_ACCEPTABLE = (() => {
  const v = process.env.BACKFILL_PARTIAL_ACCEPTABLE?.toLowerCase().trim();
  return v === '1' || v === 'true' || v === 'yes';
})();

/**
 * In strict mode (default): require every panel in the type matrix to have a
 * row for that product+week.
 * In partial-acceptable mode (BACKFILL_PARTIAL_ACCEPTABLE=1): require at least
 * one panel to have a row. Use this when a product has known-permanent gaps
 * on Meta's side (e.g. Horror Simulator never has funnel data) — strict mode
 * would loop forever on those weeks.
 */
function isProductWeekFullyLanded(
  productId: string,
  productType: ProductType,
  snapshotDate: string,
): boolean {
  const panels = PANEL_MATRIX[productType] ?? [];
  if (!panels.length) return false;
  const db = getDb();
  let landedCount = 0;
  for (const panel of panels) {
    const table = `panel_${panel}`;
    const row = db
      .prepare(`SELECT 1 FROM ${table} WHERE product_id = ? AND snapshot_date = ? LIMIT 1`)
      .get(productId, snapshotDate);
    if (row) landedCount += 1;
    else if (!PARTIAL_ACCEPTABLE) return false;
  }
  return PARTIAL_ACCEPTABLE ? landedCount > 0 : true;
}

/**
 * After a tick, verify against the DB which queued (product, week) tuples
 * actually landed and only consume those. Weeks that didn't land stay at the
 * head of the queue so the next tick retries them. This is the fix for the
 * "partial silently consumed" failure mode (postmortem §4.1): the API can
 * return ok=true for a partial product run, but if any panel-week didn't
 * persist we must NOT mark the week complete.
 */
function reconcileQueueAgainstDb(
  queue: QueueEntry[],
  productId: string,
  productType: ProductType,
): { updated: QueueEntry[]; weeksDone: string[]; weeksStill: string[] } {
  const weeksDone: string[] = [];
  const weeksStill: string[] = [];
  const updated: QueueEntry[] = [];
  for (const entry of queue) {
    if (!entry.productIds.includes(productId)) {
      updated.push(entry);
      continue;
    }
    if (isProductWeekFullyLanded(productId, productType, entry.endDate)) {
      weeksDone.push(entry.endDate);
      const remainingProducts = entry.productIds.filter(id => id !== productId);
      if (remainingProducts.length) {
        updated.push({ ...entry, productIds: remainingProducts });
      }
      // else: drop entry — every product on this week is done
    } else {
      weeksStill.push(entry.endDate);
      updated.push(entry);
    }
  }
  return { updated, weeksDone, weeksStill };
}

function loadState(): BackfillState {
  if (!fs.existsSync(STATE_PATH)) {
    return {
      started_at: null,
      last_tick_at: null,
      completed: [],
      failures: {},
      consecutive_skip_count: 0,
    };
  }
  return readJson<BackfillState>(STATE_PATH);
}

async function fetchJson(url: string, init?: RequestInit, timeoutMs = 15_000): Promise<{ status: number; body: any }> {
  // Avoid Node/undici fetch's ~300s default headers timeout. Historical
  // backfill requests are synchronous and can legitimately take 5–15+ minutes
  // before the backend sends response headers.
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = {};

    if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [key, value] of Object.entries(init.headers as Record<string, string>)) {
        headers[key] = value;
      }
    }

    const req = client.request(
      parsed,
      {
        method: init?.method ?? 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = null;
          try { body = text ? JSON.parse(text) : null; } catch { body = text; }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);

    if (init?.body) {
      req.write(init.body as string);
    }
    req.end();
  });
}

async function checkReady(): Promise<{ ready: boolean; reason?: string }> {
  try {
    const health = await fetchJson(`${API_BASE}/health`);
    if (health.status !== 200) {
      return { ready: false, reason: `health http ${health.status}` };
    }
  } catch (err) {
    return { ready: false, reason: `health unreachable: ${(err as Error).message}` };
  }

  try {
    const sched = await fetchJson(`${API_BASE}/api/scrape/scheduler`);
    if (sched.status !== 200) {
      return { ready: false, reason: `scheduler http ${sched.status}` };
    }
    if (sched.body?.running || sched.body?.worker?.running) {
      const since = sched.body?.worker?.startedAt ? ` since ${sched.body.worker.startedAt}` : '';
      return { ready: false, reason: `a collection run is already in progress${since}` };
    }
    if (sched.body?.cooldown?.active) {
      const mins = Math.round((sched.body.cooldown.remainingMs ?? 0) / 60_000);
      return { ready: false, reason: `cooldown active (~${mins}m left)` };
    }
  } catch (err) {
    return { ready: false, reason: `scheduler unreachable: ${(err as Error).message}` };
  }

  return { ready: true };
}

async function runOneWeek(entry: QueueEntry): Promise<{ ok: true; durationMs: number; summary: any }
  | { ok: false; status: number; error: string; rateLimited: boolean }> {
  const t0 = Date.now();
  // The /api/scrape/run handler runs synchronously and only responds when the
  // whole job finishes — so we must allow at minimum the per-week budget.
  const { status, body } = await fetchJson(
    `${API_BASE}/api/scrape/run`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        productIds: entry.productIds,
        dateRange: { startDate: entry.startDate, endDate: entry.endDate },
      }),
    },
    RUN_TIMEOUT_MS,
  );

  const durationMs = Date.now() - t0;

  if (status === 200 && body?.ok) {
    // Treat partial as success-for-bookkeeping — partial means at least some panels
    // landed for the week, and Meta's UI sometimes legitimately has gaps. The raw
    // CSV archive will tell us what's missing if we want to retry later.
    const allFailed = Array.isArray(body.data)
      && body.data.length > 0
      && body.data.every((p: any) => p.status === 'failed');
    if (allFailed) {
      return { ok: false, status, error: 'all products failed', rateLimited: false };
    }
    return { ok: true, durationMs, summary: body.data };
  }

  const errMsg = typeof body === 'string' ? body : (body?.error ?? `http ${status}`);
  const transientBusy = status === 409
    || /already running|in progress|busy/i.test(String(errMsg));
  const rateLimited = status === 429
    || /rate limit|cooldown|1675004/i.test(String(errMsg));
  return { ok: false, status, error: errMsg, rateLimited: rateLimited || transientBusy };
}

async function runOneProductBatch(batch: { productId: string; dateRanges: { startDate: string; endDate: string; label?: string }[] }): Promise<{ ok: true; durationMs: number; summary: any }
  | { ok: false; status: number; error: string; rateLimited: boolean }> {
  const t0 = Date.now();
  const timeoutMs = Math.max(RUN_TIMEOUT_MS, batch.dateRanges.length * RUN_TIMEOUT_MS);
  const { status, body } = await fetchJson(
    `${API_BASE}/api/scrape/run`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        productIds: [batch.productId],
        productDateRanges: [{ productId: batch.productId, dateRanges: batch.dateRanges }],
      }),
    },
    timeoutMs,
  );

  const durationMs = Date.now() - t0;

  if (status === 200 && body?.ok) {
    const allFailed = Array.isArray(body.data)
      && body.data.length > 0
      && body.data.every((p: any) => p.status === 'failed');
    if (allFailed) {
      return { ok: false, status, error: 'all products failed', rateLimited: false };
    }
    return { ok: true, durationMs, summary: body.data };
  }

  const errMsg = typeof body === 'string' ? body : (body?.error ?? `http ${status}`);
  const transientBusy = status === 409
    || /already running|in progress|busy/i.test(String(errMsg));
  const rateLimited = status === 429
    || /rate limit|cooldown|1675004/i.test(String(errMsg));
  return { ok: false, status, error: errMsg, rateLimited: rateLimited || transientBusy };
}

async function main(): Promise<number> {
  const queue = loadQueue();
  const state = loadState();
  const tickAt = new Date().toISOString();
  state.last_tick_at = tickAt;

  if (queue.length === 0) {
    log('queue empty — nothing to do');
    writeJson(STATE_PATH, state);
    return EXIT_EMPTY;
  }

  if (!state.started_at) state.started_at = tickAt;

  const batch = buildNextProductFirstBatch(queue);
  if (!batch) {
    log('queue has no runnable product batch');
    writeJson(STATE_PATH, state);
    return EXIT_ERROR;
  }
  log('inspecting product-first batch', {
    label: batch.label,
    productId: batch.productId,
    weeks: batch.dateRanges.length,
    queueLen: queue.length,
  });

  const ready = await checkReady();
  if (!ready.ready) {
    state.consecutive_skip_count = (state.consecutive_skip_count ?? 0) + 1;
    log(`skip — ${ready.reason}`, { consecutiveSkips: state.consecutive_skip_count });
    writeJson(STATE_PATH, state);
    return EXIT_SKIPPED;
  }

  log('running product-first batch', {
    label: batch.label,
    productId: batch.productId,
    weeks: batch.dateRanges.length,
    timeoutMs: Math.max(RUN_TIMEOUT_MS, batch.dateRanges.length * RUN_TIMEOUT_MS),
  });

  const result = await runOneProductBatch(batch);

  if (result.ok === true) {
    const productType = getProductType(batch.productId);
    if (!productType) {
      log('product not found in DB after run — leaving queue unchanged', {
        productId: batch.productId,
      });
      writeJson(STATE_PATH, state);
      return EXIT_ERROR;
    }
    const { updated: updatedQueue, weeksDone, weeksStill } = reconcileQueueAgainstDb(
      queue,
      batch.productId,
      productType,
    );

    // No weeks actually landed despite ok=true → treat as failure so we
    // don't silently consume the queue. This is the partial-completion guard
    // from the postmortem.
    if (weeksDone.length === 0) {
      state.failures[batch.label] = (state.failures[batch.label] ?? 0) + 1;
      state.consecutive_skip_count = 0;
      writeJson(STATE_PATH, state);
      log('batch reported ok but no weeks landed in DB — counting as failure', {
        label: batch.label,
        productId: batch.productId,
        weeksAttempted: batch.dateRanges.length,
        attempt: state.failures[batch.label],
      });
      if (state.failures[batch.label] >= MAX_FAILURES_PER_LABEL) {
        return EXIT_GIVE_UP;
      }
      return EXIT_FAILED;
    }

    state.completed.push({
      productIds: [batch.productId],
      startDate: weeksDone[0],
      endDate: weeksDone[weeksDone.length - 1],
      label: `${batch.label} (${weeksDone.length}/${batch.dateRanges.length} weeks landed)`,
      completedAt: new Date().toISOString(),
      durationMs: result.durationMs,
    });
    // Reset the label's failure count when we made progress, even if partial.
    delete state.failures[batch.label];
    state.consecutive_skip_count = 0;
    writeJson(QUEUE_PATH, updatedQueue);
    writeJson(STATE_PATH, state);
    log('product batch reconciled against DB', {
      label: batch.label,
      productId: batch.productId,
      weeksAttempted: batch.dateRanges.length,
      weeksLanded: weeksDone.length,
      weeksStillPending: weeksStill.length,
      durationMin: Math.round(result.durationMs / 60_000),
      remainingQueue: updatedQueue.length,
    });
    // Both full and partial-with-progress return DONE — the queue advanced and
    // the cron should keep firing. The leftover weeks (if any) become the head
    // of the next tick automatically via reconcileQueueAgainstDb.
    return EXIT_DONE;
  }

  // Failure path. Don't pop the batch — let the next tick retry the same product.
  if (result.rateLimited) {
    state.consecutive_skip_count = (state.consecutive_skip_count ?? 0) + 1;
    writeJson(STATE_PATH, state);
    log('rate-limited — leaving product batch at queue head', {
      label: batch.label,
      productId: batch.productId,
      error: result.error,
    });
    return EXIT_SKIPPED;
  }

  state.failures[batch.label] = (state.failures[batch.label] ?? 0) + 1;
  state.consecutive_skip_count = 0;
  writeJson(STATE_PATH, state);

  if (state.failures[batch.label] >= MAX_FAILURES_PER_LABEL) {
    log('giving up on product batch — exceeded MAX_FAILURES_PER_LABEL', {
      label: batch.label,
      productId: batch.productId,
      attempts: state.failures[batch.label],
      error: result.error,
    });
    return EXIT_GIVE_UP;
  }

  log('product batch failed — will retry next tick', {
    label: batch.label,
    productId: batch.productId,
    attempt: state.failures[batch.label],
    error: result.error,
  });
  return EXIT_FAILED;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    log('unexpected error', { error: err instanceof Error ? err.stack ?? err.message : String(err) });
    process.exit(EXIT_ERROR);
  });
