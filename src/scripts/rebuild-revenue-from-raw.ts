/**
 * Rebuild panel_revenue from raw_downloads for a specific product.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/rebuild-revenue-from-raw.ts [product_id]
 *
 * Defaults to Pixel Dungeon (6743334779111805) if no product_id given.
 */

import { getDb } from '@config/database';
import { RawDownloadModel } from '@models/rawDownloadModel';
import { RevenueModel } from '@models/revenueModel';
import { mapRevenueCsv } from '../workers/panels/csvMappers';
import type { CsvDownload } from '@scraper/analyticsCsvClient';

const productId = process.argv[2] || '6743334779111805';

const db = getDb();

// Get all unique snapshot dates for this product's revenue panel
const weeks = db
  .prepare(
    `SELECT DISTINCT snapshot_date FROM raw_downloads
     WHERE product_id=? AND panel='revenue'
     ORDER BY snapshot_date`,
  )
  .all(productId) as { snapshot_date: string }[];

console.log(`Found ${weeks.length} weeks of revenue raw data for product ${productId}`);

let rebuilt = 0;
for (const { snapshot_date } of weeks) {
  const rawRows = RawDownloadModel.findBySnapshot(productId, 'revenue', snapshot_date);

  // Convert to CsvDownload format expected by mapRevenueCsv
  const downloads: CsvDownload[] = rawRows.map(r => ({
    label: r.label,
    filename: r.filename ?? `${r.label}.csv`,
    filepath: '',
    content: r.content,
  }));

  const parsed = mapRevenueCsv(downloads);

  // Get period_days from raw_downloads (should be 7)
  const periodDays = rawRows[0]?.period_days ?? 7;

  RevenueModel.upsert({
    product_id: productId,
    snapshot_date,
    period_days: periodDays,
    total_revenue: parsed.total_revenue as number,
    addon_revenue: parsed.addon_revenue as number,
    app_sales_revenue: parsed.app_sales_revenue as number | undefined,
    total_entitlements: parsed.total_entitlements as number,
    total_refunds: parsed.total_refunds as number,
    ts_total_revenue: parsed.ts_total_revenue as any,
    ts_entitlement_grants: parsed.ts_entitlement_grants as any,
    ts_addon_revenue: parsed.ts_addon_revenue as any,
    ts_addon_entitlements: parsed.ts_addon_entitlements as any,
    addon_items: parsed.addon_items as any,
    ts_refunds: parsed.ts_refunds as any,
    ts_app_sales_revenue: parsed.ts_app_sales_revenue as any,
    ts_copies_sold: parsed.ts_copies_sold as any,
    ts_refunds_by_reason: parsed.ts_refunds_by_reason as any,
    run_id: 'rebuild-from-raw',
  });

  console.log(`  ✓ ${snapshot_date} (${downloads.length} CSVs)`);
  rebuilt++;
}

console.log(`\nRebuilt ${rebuilt} weeks of revenue data.`);

// Verify
const check = db
  .prepare(
    `SELECT snapshot_date, total_revenue, app_sales_revenue, total_refunds,
            ts_refunds IS NOT NULL as has_refunds,
            ts_refunds_by_reason IS NOT NULL as has_refunds_reason
     FROM panel_revenue WHERE product_id=? ORDER BY snapshot_date`,
  )
  .all(productId);
console.log('\nVerification:');
console.table(check);
