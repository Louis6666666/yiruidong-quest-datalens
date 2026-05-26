// Shim: physical file moved to src/meta/pacing.ts in the meta/weekly/monthly/lifecycle split.
// This re-export keeps existing `@scraper/pacing` imports working.
// Per-app pacing config (intervals, cooldown durations) will diverge later via
// weekly/pacing.ts / monthly/pacing.ts / lifecycle/pacing.ts wrappers around
// these primitives.
export * from '@meta/pacing';
