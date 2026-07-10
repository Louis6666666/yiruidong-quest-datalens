import fs from 'fs';
import path from 'path';
import { closeDb } from '@config/database';
import { RawDownloadModel } from '@models/rawDownloadModel';
import { FunnelModel } from '@models/funnelModel';
import { mapFunnelCsv } from '@workers/panels/csvMappers';
import type { CsvDownload } from '@scraper/analyticsCsvClient';

const productId = process.argv[2] || '23963943953294730';
const snapshotDate = process.argv[3];
const attribution = (process.argv[4] || 'last-touch surface') as 'last-touch surface' | 'event surface';
const periodDays = Number(process.argv[5] || 7);

if (!snapshotDate) {
  console.error('Usage: npx ts-node -r tsconfig-paths/register src/scripts/import-captured-funnel-week.ts <productId> <snapshotDate> [attribution] [periodDays]');
  process.exit(2);
}

const dir = path.resolve(process.cwd(), 'data/captures/csv', snapshotDate);
if (!fs.existsSync(dir)) {
  console.error(`Capture directory not found: ${dir}`);
  process.exit(2);
}

const files = fs.readdirSync(dir)
  .filter(file => file.endsWith('.csv') && file.startsWith('funnel_'))
  .sort();

const byLabel = new Map<string, string>();
for (const file of files) {
  const label = file.split('__')[0];
  if (!label) continue;
  byLabel.set(label, file);
}

const records = [...byLabel.entries()].map(([label, filename]) => {
  const filepath = path.join(dir, filename);
  return {
    product_id: productId,
    panel: 'funnel',
    snapshot_date: snapshotDate,
    period_days: periodDays,
    label,
    filename,
    content: fs.readFileSync(filepath, 'utf8'),
    downloaded_at: fs.statSync(filepath).mtime.toISOString(),
    run_id: 'import-captured-funnel-week',
  };
}).filter(record => record.content.trim().length > 0);

if (!records.length) {
  console.error(`No non-empty funnel CSVs found in ${dir}`);
  process.exit(1);
}

RawDownloadModel.upsertBatch(records);

const downloads: CsvDownload[] = records.map(record => ({
  label: record.label,
  filename: record.filename,
  filepath: '',
  content: record.content,
}));
const parsed = mapFunnelCsv(downloads, attribution);
FunnelModel.upsert({
  product_id: productId,
  snapshot_date: snapshotDate,
  period_days: periodDays,
  attribution,
  run_id: 'import-captured-funnel-week',
  ...parsed,
} as any);

console.log(JSON.stringify({
  ok: true,
  productId,
  snapshotDate,
  attribution,
  csvs: records.length,
  reach: (parsed as any).reach,
  clicks: (parsed as any).clicks,
  conversions: (parsed as any).conversions,
  wishlist_adds: (parsed as any).wishlist_adds,
}, null, 2));

closeDb();
