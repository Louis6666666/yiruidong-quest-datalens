/**
 * Pacing — single source of truth for "human-like" scrape timing and global cooldown.
 *
 * Stability over speed: the dashboard is a human-facing surface. Bursting through
 * panels/products/weeks is what triggered Meta's protection on 2026-04-27 (88 runs
 * in one day, ~30s apart). All timings here are jittered ranges, not constants.
 */

import fs from 'fs';
import path from 'path';
import { logger } from '@config/logger';
import { RateLimitError } from './rateLimit';

export type PauseKind = 'panel' | 'product' | 'week' | 'cooldown';

const RANGES: Record<PauseKind, [number, number]> = {
  panel:    [8_000,  14_000],   // 8–14s — switch analytics panel/page
  product:  [18_000, 28_000],   // 18–28s — switch to another product
  week:     [4_000,  8_000],    // 4–8s — switch week/date range within the same panel
  cooldown: [30 * 60_000, 30 * 60_000], // fixed 30m after rate limit
};

const COOLDOWN_HISTORY_PATH = path.join(__dirname, '..', '..', 'data', 'cooldown_history.json');
const COOLDOWN_HISTORY_MAX_ENTRIES = 50;
const PROTECTED_RECOVERY_WINDOW_MS = 6 * 60 * 60_000; // 6h
const PROTECTED_RECOVERY_THRESHOLD = 2;
const PROTECTED_RECOVERY_PENALTY_MS = 30 * 60_000;

interface CooldownEvent {
  /** Wall-clock millis when cooldown was engaged. */
  at: number;
  /** Configured cooldown duration in ms (so we know it didn't just last 1ms). */
  durationMs: number;
  /** Free-form reason (Meta rate-limit string, panel name, etc). */
  reason?: string;
}

export function jitter(min: number, max: number): number {
  return Math.floor(min + Math.random() * Math.max(0, max - min));
}

export function pauseDuration(kind: PauseKind): number {
  const [min, max] = RANGES[kind];
  return jitter(min, max);
}

// ── Density-aware pacing ───────────────────────────────────────────────────
//
// Today's incident showed that Meta's rate limiter can engage even when each
// individual click is paced ≥1s — what tipped them off was the SUM of
// requests in a short window (page.goto + click + download events stacking
// up across products). The cure is making humanPause aware of recent
// "Meta-facing actions" and stretching itself when density is high.

/** Action types that translate into a Meta-facing HTTP request. */
export type MetaActionKind = 'goto' | 'click' | 'download';

const recentActions: { at: number; kind: MetaActionKind }[] = [];
const DENSITY_WINDOW_MS = 5 * 60_000; // 5min sliding window

/** Record one Meta-facing action. Call from page.goto / .click() wrappers. */
export function recordMetaAction(kind: MetaActionKind): void {
  const now = Date.now();
  recentActions.push({ at: now, kind });
  // Drop entries outside the window so memory stays bounded.
  const cutoff = now - DENSITY_WINDOW_MS;
  while (recentActions.length && recentActions[0].at < cutoff) {
    recentActions.shift();
  }
}

/** How many Meta-facing actions in the last `windowMs` (default 5min). */
export function countRecentActions(windowMs = DENSITY_WINDOW_MS): number {
  const cutoff = Date.now() - windowMs;
  return recentActions.filter(a => a.at >= cutoff).length;
}

/**
 * Density multiplier: stretches humanPause durations when traffic has been
 * dense in the last 5 minutes. Tuned so normal intra-panel scraping (≤80
 * actions/5min, which includes combobox clicks inside one panel) has no
 * effect. Only genuine burst behavior (rapid product switching, ≥120
 * actions/5min) stretches pauses, and the cap is 1.5× to stay predictable.
 */
function densityMultiplier(): number {
  const count = countRecentActions();
  // ≤80 → 1.0×   120 → 1.5×   160+ → capped at 1.5×
  if (count <= 80) return 1.0;
  return Math.min(1.5, 1.0 + (count - 80) / 80);
}

/**
 * Sleep with a jittered delay appropriate for `kind`. Logs the wait so operators
 * can see in the journal that the worker is intentionally idle, not stuck.
 *
 * If recent traffic has been dense (many goto/click events in last 5min) the
 * pause auto-stretches by up to 3× to give Meta breathing room — that's the
 * one place we can voluntarily back off without changing the per-input
 * physical-limit constraint.
 */
export async function humanPause(kind: PauseKind, label?: string): Promise<void> {
  const baseMs = pauseDuration(kind);
  const mult = densityMultiplier();
  const ms = Math.round(baseMs * mult);
  const tag = label ? ` (${label})` : '';
  const densityNote = mult > 1.05 ? ` [density×${mult.toFixed(1)}, ${countRecentActions()} actions/5min]` : '';
  logger.info(`[pacing] ${kind} pause ${Math.round(ms / 1000)}s${tag}${densityNote}`);
  await new Promise(resolve => setTimeout(resolve, ms));
}

// ── Global cooldown ─────────────────────────────────────────────────────────
//
// Once Meta rate-limits us, we treat that as a hard signal that the platform
// thinks we're abusing it. We refuse to send any more traffic until the
// cooldown expires — even from /trigger, the scheduler, or /run.

let cooldownUntil = 0;
let cooldownReason: string | undefined;
let currentCooldownBypass:
  | { until: number; reason?: string }
  | null = null;

export function setCooldown(ms = pauseDuration('cooldown'), reason?: string): void {
  const until = Date.now() + ms;
  if (until > cooldownUntil) {
    cooldownUntil = until;
    cooldownReason = reason;
    logger.warn(`[pacing] cooldown engaged for ${Math.round(ms / 60_000)}m — ${reason ?? 'rate limit'}`);
    appendCooldownEvent({ at: Date.now(), durationMs: ms, reason });
  }
}

function appendCooldownEvent(event: CooldownEvent): void {
  try {
    const events = readCooldownHistory();
    events.push(event);
    // Keep only the most recent N to bound file size.
    const trimmed = events.slice(-COOLDOWN_HISTORY_MAX_ENTRIES);
    fs.mkdirSync(path.dirname(COOLDOWN_HISTORY_PATH), { recursive: true });
    fs.writeFileSync(COOLDOWN_HISTORY_PATH, JSON.stringify(trimmed, null, 2));
  } catch (err) {
    logger.warn(`[pacing] failed to persist cooldown history: ${err instanceof Error ? err.message : err}`);
  }
}

function readCooldownHistory(): CooldownEvent[] {
  try {
    if (!fs.existsSync(COOLDOWN_HISTORY_PATH)) return [];
    const raw = fs.readFileSync(COOLDOWN_HISTORY_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function getPersistedActiveCooldown(): { until: number; remainingMs: number; reason?: string } | null {
  const now = Date.now();
  let active: { until: number; remainingMs: number; reason?: string } | null = null;
  for (const event of readCooldownHistory()) {
    if (!event || typeof event.at !== 'number' || typeof event.durationMs !== 'number') continue;
    const until = event.at + event.durationMs;
    if (until <= now) continue;
    if (!active || until > active.until) {
      active = { until, remainingMs: until - now, reason: event.reason };
    }
  }
  return active;
}

/**
 * How many cooldown events fired in the last `windowMs` window.
 * Reads from the persistent history so it survives server restarts —
 * critical because today's incident showed kill-restart cycles charging
 * straight back into Meta after their 30m cooldown expired locally.
 */
export function countRecentCooldowns(windowMs: number = PROTECTED_RECOVERY_WINDOW_MS): number {
  const cutoff = Date.now() - windowMs;
  return readCooldownHistory().filter(e => e.at >= cutoff).length;
}

/**
 * If we triggered ≥ N cooldowns in the recent window, Meta is treating us
 * as suspicious; bare local-cooldown expiry is not enough — extend by an
 * additional penalty so we let the platform-side counters fully decay.
 *
 * Call at scrape entry points (worker.run, scheduler tick, /trigger,
 * /scrape/run, /scrape/backfill). Either no-op (clean recent history) or
 * raises a fresh RateLimitError so the caller bails cleanly without
 * starting a new browser session.
 */
export function assertNotInProtectedRecovery(): void {
  const recent = countRecentCooldowns();
  if (recent < PROTECTED_RECOVERY_THRESHOLD) return;
  // Already cooling down? Let assertNotCoolingDown handle the error message.
  if (getCooldownState().active) return;
  // Engage an automatic extra cooldown so all entry points stay silent.
  setCooldown(PROTECTED_RECOVERY_PENALTY_MS, `protected recovery: ${recent} cooldowns in last 6h`);
  throw new RateLimitError(
    `Protected recovery: ${recent} cooldowns in last 6h, extending cooldown by ${PROTECTED_RECOVERY_PENALTY_MS / 60_000}m`,
    PROTECTED_RECOVERY_PENALTY_MS,
  );
}

export function clearCooldown(): void {
  cooldownUntil = 0;
  cooldownReason = undefined;
}

/**
 * Emergency/manual-only escape hatch.
 *
 * This does not clear persisted cooldown state and it does not disable future
 * cooldowns. It only lets the current process ignore the cooldown that was
 * already active at the moment this function was called. If Meta returns a
 * fresh 429/503 and setCooldown() extends the cooldown, assertNotCoolingDown()
 * will throw again.
 */
export function bypassCurrentCooldownForProcess(): void {
  const state = getCooldownState();
  currentCooldownBypass = state.active
    ? { until: state.until, reason: state.reason }
    : { until: 0 };
  logger.warn(
    `[pacing] current-process cooldown bypass enabled until ${new Date(currentCooldownBypass.until).toISOString()}` +
    `${currentCooldownBypass.reason ? ` — ${currentCooldownBypass.reason}` : ''}`,
  );
}

export function getCooldownState(): { active: boolean; until: number; remainingMs: number; reason?: string } {
  const remainingMs = Math.max(0, cooldownUntil - Date.now());
  const memoryState = { active: remainingMs > 0, until: cooldownUntil, remainingMs, reason: cooldownReason };
  const persisted = getPersistedActiveCooldown();
  if (!persisted) return memoryState;
  if (!memoryState.active || persisted.until > memoryState.until) {
    return { active: true, until: persisted.until, remainingMs: persisted.remainingMs, reason: persisted.reason };
  }
  return memoryState;
}

/**
 * Throws RateLimitError if a cooldown is currently active. Call this at every
 * scrape entry point (worker, scheduler, /trigger, /run, /backfill loop head).
 */
export function assertNotCoolingDown(): void {
  const state = getCooldownState();
  if (!state.active) return;
  if (currentCooldownBypass && state.until <= currentCooldownBypass.until) {
    logger.warn(
      `[pacing] bypassing pre-existing cooldown in this process: ${Math.round(state.remainingMs / 1000)}s remaining` +
      `${state.reason ? ` (${state.reason})` : ''}`,
    );
    return;
  }
  throw new RateLimitError(
    `Cooldown active: ${Math.round(state.remainingMs / 1000)}s remaining (${state.reason ?? 'rate limit'})`,
    state.remainingMs,
  );
}
