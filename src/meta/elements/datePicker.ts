/**
 * Date-range picker — base-layer element.
 *
 * `setAnalyticsDateRange` clicks the in-page date button, opens the
 * calendar widget, navigates to the right month, picks start + end day,
 * and waits for the chart graphql refresh. Used when a panel page is
 * already open and we just want to change the date range without a full
 * URL navigation.
 *
 * Implementation currently lives in src/scraper/analyticsCsvClient.ts.
 */

export { setAnalyticsDateRange } from '@scraper/analyticsCsvClient';
