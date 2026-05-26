/**
 * Weekly persister.
 *
 * Currently delegates to the shared @workers/persister.persistPanelData so
 * weekly and the legacy ScrapingWorker write to panel_* tables through the
 * same code path. Future divergence point: add a field-level last-known-good
 * merge here (per `feedback_last_known_good_to_frontend`) so a partial
 * weekly result never overwrites a non-null stored value with null.
 */

import { persistPanelData } from '@workers/persister';
import type { PanelScrapeResult } from './types';

export function persistWeeklyPanel(result: PanelScrapeResult, runId: string): { success: boolean; error?: string } {
  const r = persistPanelData(result, runId);
  return { success: r.success, error: r.error };
}
