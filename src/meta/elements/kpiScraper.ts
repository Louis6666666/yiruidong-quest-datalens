/**
 * Chart KPI scraper — base-layer element.
 *
 * `scrapeChartKpi(page, buttonIndex, label)` reads the headline KPI text
 * shown above each chart section on the dashboard (e.g. "$5,678 USD" or
 * "6,509 Entitlements") and parses out the numeric value. Used by
 * revenue, engagement, and addon collectors to capture per-chart KPIs
 * alongside the CSV downloads.
 *
 * Implementation currently lives in src/scraper/analyticsCsvClient.ts.
 */

export { scrapeChartKpi } from '@scraper/analyticsCsvClient';
export type { ChartKpi } from '@scraper/analyticsCsvClient';
