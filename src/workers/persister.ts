/**
 * Panel Data Persister
 *
 * Takes raw scraped data from PanelScrapeResult and persists it to the database
 * via the appropriate model's upsert() method. Handles JSON serialization and
 * data mapping from scraper output to model input format.
 */

import { logger } from '@config/logger';
import { OverviewModel } from '@models/overviewModel';
import { FunnelModel } from '@models/funnelModel';
import { RevenueModel } from '@models/revenueModel';
import { AddonContentModel } from '@models/addonContentModel';
import { EngagementModel } from '@models/engagementModel';
import type { PanelScrapeResult } from './types';
import type { PanelName } from '../types/panels';

interface PersistResult {
  panel: PanelName;
  success: boolean;
  error?: string;
}

/**
 * Persist scraped panel data to the database.
 * Maps raw scraper output to the correct model's upsert() input.
 */
export function persistPanelData(result: PanelScrapeResult, runId: string): PersistResult {
  if (!result.success || !result.data) {
    return { panel: result.panel, success: false, error: result.error ?? 'No data' };
  }

  try {
    const data = { ...result.data, run_id: runId } as any;

    switch (result.panel) {
      case 'overview':
        OverviewModel.upsert(data);
        break;
      case 'funnel':
        FunnelModel.upsert(data);
        break;
      case 'revenue':
        RevenueModel.upsert(data);
        break;
      case 'addon_content':
        AddonContentModel.upsert(data);
        break;
      case 'engagement':
        EngagementModel.upsert(data);
        break;
      default:
        return { panel: result.panel, success: false, error: `Unknown panel: ${result.panel}` };
    }

    logger.info(`Persisted ${result.panel} data for product ${result.data.product_id}`);
    return { panel: result.panel, success: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`Failed to persist ${result.panel}`, { msg });
    return { panel: result.panel, success: false, error: msg };
  }
}
