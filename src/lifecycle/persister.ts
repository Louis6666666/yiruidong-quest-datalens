/**
 * Lifecycle persister. Skeleton placeholder.
 *
 * Writes to the same panel_* tables as weekly + monthly, but with the
 * strictest last-known-good merge policy (`feedback_last_known_good_to_frontend`):
 * even though backfill is filling historical gaps, NEVER overwrite a non-null
 * stored value with a null/empty new value — backfill regressions are the
 * primary attack vector for data corruption.
 *
 * Calls shared shadow promoter (src/workers/promoter.ts) per panel write so
 * the shadow timeline stays in sync as weeks are filled.
 */

export {};
