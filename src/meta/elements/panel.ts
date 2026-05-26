/**
 * Analytics panel entry — base-layer primitive.
 *
 * `openAnalyticsPanel` navigates to a product's analytics panel URL,
 * waits for networkidle, and runs `assertPageHealthy` (with one
 * navigation-reset retry on no_data). Used by every collector before
 * any panel-specific work.
 *
 * Implementation currently lives in src/scraper/analyticsCsvClient.ts;
 * iterate the panel-entry logic there for now. This file exists so
 * future moves have a canonical home, and importers can write
 * `@meta/elements/panel` to express the intent.
 */

export { openAnalyticsPanel } from '@scraper/analyticsCsvClient';
