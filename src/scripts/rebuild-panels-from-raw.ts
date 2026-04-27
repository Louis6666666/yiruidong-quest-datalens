/**
 * Rebuild all panel tables from raw_downloads for a specific product.
 * Fixes corrupted data caused by empty scrapes overwriting good data.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/rebuild-panels-from-raw.ts [product_id] [panel]
 *
 * Examples:
 *   npx ts-node -r tsconfig-paths/register src/scripts/rebuild-panels-from-raw.ts           # all panels, Pixel Dungeon
 *   npx ts-node -r tsconfig-paths/register src/scripts/rebuild-panels-from-raw.ts 6743334779111805 addon_content
 */

import { getDb } from '@config/database';
import { RawDownloadModel } from '@models/rawDownloadModel';
import { RevenueModel } from '@models/revenueModel';
import { AddonContentModel } from '@models/addonContentModel';
import { EngagementModel } from '@models/engagementModel';
import { FunnelModel } from '@models/funnelModel';
import { mapRevenueCsv, mapAddonContentCsv, mapEngagementCsv, mapFunnelCsv } from '../workers/panels/csvMappers';
import type { CsvDownload } from '@scraper/analyticsCsvClient';

const productId = process.argv[2] || '6743334779111805';
const panelFilter = process.argv[3] || null; // optional: 'revenue', 'addon_content', 'engagement', 'funnel'

const db = getDb();

function toCsvDownloads(rawRows: ReturnType<typeof RawDownloadModel.findBySnapshot>): CsvDownload[] {
  return rawRows.map(r => ({
    label: r.label,
    filename: r.filename ?? `${r.label}.csv`,
    filepath: '',
    content: r.content,
  }));
}

function getWeeks(panel: string) {
  return db
    .prepare('SELECT DISTINCT snapshot_date FROM raw_downloads WHERE product_id=? AND panel=? ORDER BY snapshot_date')
    .all(productId, panel) as { snapshot_date: string }[];
}

const panels = panelFilter ? [panelFilter] : ['revenue', 'addon_content', 'engagement', 'funnel'];

for (const panel of panels) {
  const weeks = getWeeks(panel);
  if (!weeks.length) {
    console.log(`${panel}: no raw data found, skipping`);
    continue;
  }
  console.log(`\n${panel}: rebuilding ${weeks.length} weeks...`);

  for (const { snapshot_date } of weeks) {
    const rawRows = RawDownloadModel.findBySnapshot(productId, panel, snapshot_date);
    const downloads = toCsvDownloads(rawRows);
    const periodDays = rawRows[0]?.period_days ?? 7;
    const base = { product_id: productId, snapshot_date, period_days: periodDays, run_id: 'rebuild-from-raw' };

    try {
      switch (panel) {
        case 'revenue': {
          const parsed = mapRevenueCsv(downloads);
          RevenueModel.upsert({ ...base, ...parsed } as any);
          break;
        }
        case 'addon_content': {
          const parsed = mapAddonContentCsv(downloads);
          AddonContentModel.upsert({ ...base, ...parsed } as any);
          break;
        }
        case 'engagement': {
          const parsed = mapEngagementCsv(downloads);
          EngagementModel.upsert({ ...base, ...parsed } as any);
          break;
        }
        case 'funnel': {
          const parsed = mapFunnelCsv(downloads);
          FunnelModel.upsert({ ...base, ...parsed } as any);
          break;
        }
      }
      console.log(`  ✓ ${snapshot_date} (${downloads.length} CSVs)`);
    } catch (err) {
      console.error(`  ✗ ${snapshot_date}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

// Verification
console.log('\n── Verification ──');
for (const panel of panels) {
  const table = panel === 'addon_content' ? 'panel_addon_content' : `panel_${panel}`;
  const rows = db
    .prepare(`SELECT snapshot_date, total_revenue, total_entitlements FROM ${table} WHERE product_id=? ORDER BY snapshot_date DESC LIMIT 5`)
    .all(productId) as any[];
  console.log(`\n${panel} (latest 5):`);
  console.table(rows);
}
