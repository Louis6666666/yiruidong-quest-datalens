/**
 * Monthly orchestrator — 12 products × prior month.
 *
 * Skeleton placeholder. Monthly scraping diverges from weekly in one major
 * way: period_days >= 28 means CSV downloads are NOT applicable (Meta's
 * monthly view aggregates and doesn't expose per-day CSVs — see memory
 * `feedback_monthly_no_csv.md`). Monthly must use DOM + graphql capture only,
 * via the same dashboardClient path the overview panel already uses.
 *
 * The current production monthly task runs through src/workers/scrapingWorker.ts
 * just like weekly, branching on `period_days >= 28` internally. This will lift
 * out into its own runMonthly() once weekly is validated.
 */

export async function runMonthly(): Promise<void> {
  throw new Error('monthly/orchestrator: not yet implemented; scheduler still uses src/workers/scrapingWorker.ts');
}
