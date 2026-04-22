/**
 * One-time script: fix refund data in panel_revenue.ts_total_revenue
 *
 * The old mapper read 'Revenue (USD)' for refund rows (always empty → 0).
 * The CSV actually stores refunds in 'Refunds (USD)' column.
 * This script re-parses all CSV files and updates matching DB snapshots.
 *
 * Usage: npx tsx src/reparse-revenue-csv.ts
 */
import fs from 'fs';
import path from 'path';
import { getDb } from '@config/database';
import { parseCsv, parseMoney } from '@scraper/csvUtils';

const CSV_DIR = path.join(__dirname, '../data/captures/csv');
const PRODUCT_ID = '23963943953294730';

function main() {
  const db = getDb();

  // Read all revenue_total_revenue CSV files
  const csvFiles = fs.readdirSync(CSV_DIR)
    .filter(f => f.includes('total_revenue') && f.endsWith('.csv'))
    .sort();

  console.log(`Found ${csvFiles.length} total_revenue CSV files`);

  // Build a map: date+type → correct revenue value from CSV
  const corrections = new Map<string, number>();

  for (const file of csvFiles) {
    const content = fs.readFileSync(path.join(CSV_DIR, file), 'utf8');
    const rows = parseCsv(content);
    for (const row of rows) {
      const isRefund = row['Revenue type']?.toLowerCase().includes('refund');
      const date = row.Date;
      if (!date) continue;
      const type = isRefund ? 'refunds' : 'purchases';
      const revenue = isRefund
        ? parseMoney(row['Refunds (USD)']) ?? 0
        : parseMoney(row['Revenue (USD)']) ?? 0;
      corrections.set(`${date}||${type}`, revenue);
    }
  }

  console.log(`Built ${corrections.size} date+type corrections`);
  const nonZeroRefunds = [...corrections.entries()].filter(([k, v]) => k.includes('refunds') && v !== 0);
  console.log(`Non-zero refunds: ${nonZeroRefunds.length}`);
  nonZeroRefunds.forEach(([k, v]) => console.log(`  ${k}: ${v}`));

  // Update each DB row's ts_total_revenue
  const allRows = db.prepare(
    `SELECT id, snapshot_date, ts_total_revenue FROM panel_revenue WHERE product_id = ?`
  ).all(PRODUCT_ID) as { id: number; snapshot_date: string; ts_total_revenue: string | null }[];

  let updatedCount = 0;
  for (const row of allRows) {
    if (!row.ts_total_revenue) continue;
    const ts = JSON.parse(row.ts_total_revenue) as Array<{ date: string; type: string; revenue: number }>;
    let changed = false;

    for (const entry of ts) {
      const key = `${entry.date}||${entry.type}`;
      const correctValue = corrections.get(key);
      if (correctValue !== undefined && correctValue !== entry.revenue) {
        console.log(`  [${row.snapshot_date}] ${entry.date} ${entry.type}: ${entry.revenue} → ${correctValue}`);
        entry.revenue = correctValue;
        changed = true;
      }
    }

    if (changed) {
      db.prepare(`UPDATE panel_revenue SET ts_total_revenue = ? WHERE id = ?`)
        .run(JSON.stringify(ts), row.id);
      updatedCount++;
    }
  }

  console.log(`Updated ${updatedCount} of ${allRows.length} DB rows. Done.`);
}

main();
