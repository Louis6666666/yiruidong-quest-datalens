/**
 * Monthly pacing config. Skeleton placeholder.
 *
 * Monthly is the slowest of the three apps — 12 products × 5 panels × no CSV
 * means each panel is a DOM dwell + graphql wait, not a fast download. Per-panel
 * pause can be tighter than lifecycle but the run cadence is once/month, so we
 * have plenty of budget for human-like dwells.
 */

export {};
