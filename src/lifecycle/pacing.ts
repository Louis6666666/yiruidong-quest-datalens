/**
 * Lifecycle pacing config. Skeleton placeholder.
 *
 * Heaviest pacing of the three apps. Backfilling 50–100 weeks for one product
 * touches Meta ~5× more total events than a weekly run. To stay below the
 * behavioral threshold per memory `feedback_qsdb_behavioral_detection`:
 *
 *   - between weeks: 8–14s (vs weekly's 4–8s)
 *   - between panels: 12–20s (vs weekly's 8–14s)
 *   - hard pause every 10 weeks: 60–120s with browser kept warm
 *   - if cooldown engages: full stop, no resume until operator clears
 *
 * Eventual implementation wraps @meta/pacing primitives with these constants.
 */

export {};
