/**
 * Overview collector — middle layer.
 *
 * Architecturally peer to funnel/revenue/addon/engagement collectors, but
 * works very differently:
 *   1. **No CSV downloads.** The overview page doesn't expose Download CSV
 *      buttons. All data comes from two complementary sources:
 *        - GraphQL response interception (chart time series: installs, active
 *          users, addon revenue, avg time spent — captured via dashboardClient
 *          before page.goto)
 *        - DOM scraping (lifetime KPIs, ratings, top countries)
 *      Both sources are merged; DOM wins for scalar values.
 *   2. **PanelScraper-shaped object, not a download* function.** Because of
 *      the network-listener-first design, the implementation lives as
 *      `OverviewScraper` (a `PanelScraper` with a `scrape()` method) rather
 *      than a `downloadOverviewCsvs(page, product, dateRange)` function.
 *
 * Canonical implementation: `src/workers/panels/overviewScraper.ts`. The
 * weekly/monthly/lifecycle scrapers/ folders each carry a private copy
 * scoped to that app. Iterate the production logic in the canonical file;
 * the copies are picked up by their app's orchestrator via local imports.
 *
 * When the rest of the collector layer is fully physically split out and
 * the element primitives move to @meta/elements/ for real, this file will
 * be the natural home for shared overview merge logic + the OverviewScraper
 * object.
 */

export { OverviewScraper } from '@workers/panels/overviewScraper';
