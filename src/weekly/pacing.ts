/**
 * Weekly pacing config — thin re-export of @meta/pacing during the skeleton
 * phase. Future divergence: weekly-specific interval ranges (e.g. shorter
 * per-panel pause than lifecycle, since weekly runs once and is time-bounded).
 */

export { humanPause, assertNotCoolingDown, recordMetaAction, jitter, pauseDuration } from '@meta/pacing';
export type { PauseKind, MetaActionKind } from '@meta/pacing';
