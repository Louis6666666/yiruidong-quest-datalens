/**
 * Lifecycle failure policy. Skeleton placeholder.
 *
 * Hard rule: any anomaly (HTTP 4xx/5xx, auth redirect, "Temporarily Blocked"
 * text, response timeout, missing DOM after wait) → STOP entire run, leave
 * browser open, write `current_week.json` so operator can resume.
 *
 * No auto-retry. No "let's try Previous". No diversifying actions. Per memory
 * `feedback_silence_means_back_off` and `feedback_dont_engineer_away_stop_signals`.
 *
 * The only exception is per-panel no_data fast-skip — that's a legitimate
 * Meta-side gap (e.g., free_referral has no revenue), not an anomaly.
 */

export {};
