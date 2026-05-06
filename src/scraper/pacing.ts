/**
 * Pacing — single source of truth for "human-like" scrape timing and global cooldown.
 *
 * Stability over speed: the dashboard is a human-facing surface. Bursting through
 * panels/products/weeks is what triggered Meta's protection on 2026-04-27 (88 runs
 * in one day, ~30s apart). All timings here are jittered ranges, not constants.
 */

import { logger } from '@config/logger';
import { RateLimitError } from './rateLimit';

export type PauseKind = 'panel' | 'product' | 'week' | 'cooldown';

const RANGES: Record<PauseKind, [number, number]> = {
  panel:    [8_000,  14_000],   // 8–14s — switch analytics panel/page
  product:  [18_000, 28_000],   // 18–28s — switch to another product
  week:     [4_000,  8_000],    // 4–8s — switch week/date range within the same panel
  cooldown: [30 * 60_000, 30 * 60_000], // fixed 30m after rate limit
};

export function jitter(min: number, max: number): number {
  return Math.floor(min + Math.random() * Math.max(0, max - min));
}

export function pauseDuration(kind: PauseKind): number {
  const [min, max] = RANGES[kind];
  return jitter(min, max);
}

/**
 * Sleep with a jittered delay appropriate for `kind`. Logs the wait so operators
 * can see in the journal that the worker is intentionally idle, not stuck.
 */
export async function humanPause(kind: PauseKind, label?: string): Promise<void> {
  const ms = pauseDuration(kind);
  const tag = label ? ` (${label})` : '';
  logger.info(`[pacing] ${kind} pause ${Math.round(ms / 1000)}s${tag}`);
  await new Promise(resolve => setTimeout(resolve, ms));
}

// ── Global cooldown ─────────────────────────────────────────────────────────
//
// Once Meta rate-limits us, we treat that as a hard signal that the platform
// thinks we're abusing it. We refuse to send any more traffic until the
// cooldown expires — even from /trigger, the scheduler, or /run.

let cooldownUntil = 0;
let cooldownReason: string | undefined;

export function setCooldown(ms = pauseDuration('cooldown'), reason?: string): void {
  const until = Date.now() + ms;
  if (until > cooldownUntil) {
    cooldownUntil = until;
    cooldownReason = reason;
    logger.warn(`[pacing] cooldown engaged for ${Math.round(ms / 60_000)}m — ${reason ?? 'rate limit'}`);
  }
}

export function clearCooldown(): void {
  cooldownUntil = 0;
  cooldownReason = undefined;
}

export function getCooldownState(): { active: boolean; until: number; remainingMs: number; reason?: string } {
  const remainingMs = Math.max(0, cooldownUntil - Date.now());
  return { active: remainingMs > 0, until: cooldownUntil, remainingMs, reason: cooldownReason };
}

/**
 * Throws RateLimitError if a cooldown is currently active. Call this at every
 * scrape entry point (worker, scheduler, /trigger, /run, /backfill loop head).
 */
export function assertNotCoolingDown(): void {
  const state = getCooldownState();
  if (!state.active) return;
  throw new RateLimitError(
    `Cooldown active: ${Math.round(state.remainingMs / 1000)}s remaining (${state.reason ?? 'rate limit'})`,
    state.remainingMs,
  );
}
