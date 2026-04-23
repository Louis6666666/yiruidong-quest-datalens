/**
 * One-time script: import existing CSV files from disk into raw_downloads table.
 *
 * Usage: npx ts-node -r tsconfig-paths/register src/scripts/backfill-raw-downloads.ts
 */

import fs from 'fs';
import path from 'path';
import { getDb } from '@config/database';
import { RawDownloadModel } from '@models/rawDownloadModel';
import { env } from '@config/env';

// Run migrations first
import { runMigrations } from '@config/migrate';

const CSV_BASE = path.join(env.SCRAPER_CAPTURE_DIR, 'csv');

// Product ID — the only product in the database
const PRODUCT_ID = '23963943953294730';

function labelToPanel(label: string): string {
  if (label.startsWith('addon_')) return 'addon_content';
  if (label.startsWith('engagement_')) return 'engagement';
  if (label.startsWith('funnel_')) return 'funnel';
  if (label.startsWith('revenue_')) return 'revenue';
  return 'unknown';
}

async function main() {
  // Ensure migrations are applied (creates raw_downloads table)
  runMigrations();

  const csvDir = CSV_BASE;
  if (!fs.existsSync(csvDir)) {
    console.error(`CSV directory not found: ${csvDir}`);
    process.exit(1);
  }

  // Find all date-named subdirectories (YYYY-MM-DD)
  const dateDirs = fs.readdirSync(csvDir)
    .filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name))
    .sort();

  console.log(`Found ${dateDirs.length} weekly snapshot directories`);

  let totalFiles = 0;
  let totalImported = 0;

  for (const snapshotDate of dateDirs) {
    const dirPath = path.join(csvDir, snapshotDate);
    const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.csv'));

    // Group by label (take latest file per label since some have duplicates from retries)
    const byLabel = new Map<string, { filename: string; filepath: string }>();
    for (const file of files) {
      const labelMatch = file.match(/^(.+?)__(.+)$/);
      if (!labelMatch) continue;
      const label = labelMatch[1];
      // Keep the latest file (sorted alphabetically, later dates come last)
      const existing = byLabel.get(label);
      if (!existing || file > existing.filename) {
        byLabel.set(label, { filename: file, filepath: path.join(dirPath, file) });
      }
    }

    const records = [];
    for (const [label, { filename, filepath }] of byLabel) {
      const panel = labelToPanel(label);
      if (panel === 'unknown') {
        console.warn(`  Skipping unknown panel for label: ${label}`);
        continue;
      }

      const content = fs.readFileSync(filepath, 'utf8');
      if (!content.trim()) {
        console.warn(`  Skipping empty file: ${filename}`);
        continue;
      }

      records.push({
        product_id: PRODUCT_ID,
        panel,
        snapshot_date: snapshotDate,
        period_days: 7,
        label,
        filename,
        content,
        downloaded_at: fs.statSync(filepath).mtime.toISOString(),
      });
    }

    if (records.length > 0) {
      RawDownloadModel.upsertBatch(records);
      totalImported += records.length;
    }

    totalFiles += files.length;
    console.log(`  ${snapshotDate}: ${files.length} files on disk → ${records.length} unique CSVs imported`);
  }

  // Also handle root-level CSV files (from non-weekly scrapes, snapshot_date unknown)
  const rootCsvs = fs.readdirSync(csvDir).filter(f => f.endsWith('.csv'));
  if (rootCsvs.length > 0) {
    console.log(`\n  ${rootCsvs.length} root-level CSV files found (skipped — no snapshot_date)`);
  }

  console.log(`\nBackfill complete: ${totalImported} CSVs imported from ${dateDirs.length} weeks (${totalFiles} files on disk)`);

  // Print summary
  const summary = RawDownloadModel.getWeekSummary(PRODUCT_ID);
  console.log('\nRaw downloads summary:');
  let currentDate = '';
  for (const row of summary) {
    if (row.snapshot_date !== currentDate) {
      currentDate = row.snapshot_date;
      process.stdout.write(`  ${currentDate}: `);
    }
    process.stdout.write(`${row.panel}(${row.csv_count}) `);
    // Check if next row is a different date
    const idx = summary.indexOf(row);
    if (idx === summary.length - 1 || summary[idx + 1].snapshot_date !== currentDate) {
      process.stdout.write('\n');
    }
  }
}

main().catch(err => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
