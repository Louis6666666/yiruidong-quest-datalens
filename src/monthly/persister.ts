/**
 * Monthly persister. Skeleton placeholder.
 *
 * Same panel_* tables as weekly, but rows are keyed by (product_id,
 * snapshot_date=month-end, period_days>=28). Avoid the snapshot_date collision
 * gotcha noted in scrapingWorker.ts: a month-end that falls on Sunday shares
 * snapshot_date with the weekly row for the same Sunday — always include
 * period_days in upsert/lookup.
 */

export {};
