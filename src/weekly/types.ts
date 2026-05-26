/**
 * Weekly types — currently a thin re-export of src/workers/types.ts so the
 * copied panel scrapers in src/weekly/scrapers/ continue to resolve `../types`
 * during the skeleton phase.
 *
 * When weekly diverges (own PanelScraper interface, own PanelScrapeResult
 * shape, etc.) this file becomes the canonical declaration and the re-export
 * goes away.
 */

export * from '@workers/types';
