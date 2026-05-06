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
import { RawDownloadModel } from '@models/rawDownloadModel';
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
 *
 * Empty-CSV guard: if a CSV-bearing panel returns 0 downloads or every
 * download is empty, throw instead of writing an all-zero panel row. The
 * Pixel Dungeon 2025-11-02 incident wrote `total_revenue=0` because the
 * scraper got back no CSVs and the persister silently mapped that to a
 * "row exists, all zeros" record — which then made `panelHasData` skip
 * the week forever on resume. Treating this as a hard failure forces a
 * retry on the next tick and surfaces the issue in run status.
 */
export function persistPanelData(result: PanelScrapeResult, runId: string): PersistResult {
  if (!result.success || !result.data) {
    return { panel: result.panel, success: false, error: result.error ?? 'No data' };
  }

  // Overview is the only panel that legitimately has no CSV downloads
  // (it uses the dashboard JSON capture path). Every other panel must
  // produce at least one non-empty CSV.
  if (result.panel !== 'overview') {
    const downloads = result.downloads ?? [];
    const hasContent = downloads.some(dl => (dl.content ?? '').trim().length > 0);
    if (!hasContent) {
      const msg = `${result.panel} produced ${downloads.length} CSVs, none with content — refusing to persist all-zero row`;
      logger.warn(`[persist] ${msg} (product=${result.data.product_id} snapshot=${result.data.snapshot_date})`);
      return { panel: result.panel, success: false, error: msg };
    }
  }

  try {
    // Archive raw CSV downloads first (data safety layer)
    if (result.downloads?.length && result.data) {
      const now = new Date().toISOString();
      RawDownloadModel.upsertBatch(
        result.downloads.map(dl => ({
          product_id: result.data!.product_id,
          panel: result.panel,
          snapshot_date: result.data!.snapshot_date,
          period_days: result.data!.period_days ?? 7,
          label: dl.label,
          filename: dl.filename,
          content: dl.content,
          downloaded_at: now,
          run_id: runId,
        })),
      );
      logger.info(`Archived ${result.downloads.length} raw CSVs for ${result.panel} (${result.data.snapshot_date})`);
    }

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
