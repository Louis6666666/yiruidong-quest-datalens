/**
 * Register all panel scrapers at startup.
 * Add new scrapers here as they are implemented.
 */

import { registerScraper } from './registry';
import { OverviewScraper } from './panels/overviewScraper';
import { FunnelScraper } from './panels/funnelScraper';
import { RevenueScraper } from './panels/revenueScraper';
import { AddonContentScraper } from './panels/addonContentScraper';
import { EngagementScraper } from './panels/engagementScraper';

export function registerAllScrapers(): void {
  registerScraper(OverviewScraper);
  registerScraper(FunnelScraper);
  registerScraper(RevenueScraper);
  registerScraper(AddonContentScraper);
  registerScraper(EngagementScraper);
}
