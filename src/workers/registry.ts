/**
 * Panel Scraper Registry
 *
 * Central registry for all panel scrapers. New panels are registered here,
 * and the scraping worker iterates over registered scrapers to collect data.
 *
 * TO ADD A NEW PANEL SCRAPER:
 * 1. Create a file in src/workers/panels/ (e.g., overviewScraper.ts)
 * 2. Implement the PanelScraper interface from workers/types
 * 3. Import and register it here via registerScraper()
 */

import type { PanelScraper } from './types';
import type { PanelName } from '../types/panels';

const scrapers = new Map<PanelName, PanelScraper>();

/**
 * Register a panel scraper. Called once at startup for each implemented panel.
 */
export function registerScraper(scraper: PanelScraper): void {
  if (scrapers.has(scraper.name)) {
    console.warn(`[ScraperRegistry] Overwriting existing scraper for panel: ${scraper.name}`);
  }
  scrapers.set(scraper.name, scraper);
}

/**
 * Get a registered scraper by panel name.
 */
export function getScraper(panel: PanelName): PanelScraper | undefined {
  return scrapers.get(panel);
}

/**
 * Get all registered scrapers.
 */
export function getAllScrapers(): PanelScraper[] {
  return Array.from(scrapers.values());
}

/**
 * Get names of all registered panels.
 */
export function getRegisteredPanels(): PanelName[] {
  return Array.from(scrapers.keys());
}
