/**
 * Tab switcher — base-layer element.
 *
 * `clickTab(page, name)` finds a `[role=tab]` by exact name and clicks it.
 * Returns `false` silently if the tab doesn't exist on the page (safe to
 * try multiple candidate names). Used by revenue, addon, engagement, and
 * funnel collectors to cycle through chart tabs.
 *
 * Implementation currently lives in src/scraper/analyticsCsvClient.ts.
 */

export { clickTab } from '@scraper/analyticsCsvClient';
