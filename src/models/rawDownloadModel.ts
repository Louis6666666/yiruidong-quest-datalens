import crypto from 'crypto';
import { getDb } from '@config/database';

export interface RawDownloadRecord {
  product_id: string;
  panel: string;
  snapshot_date: string;
  period_days: number;
  label: string;
  filename?: string;
  content: string;
  content_hash?: string;
  downloaded_at: string;
  run_id?: string;
}

export const RawDownloadModel = {
  /**
   * Batch upsert raw CSV downloads (wrapped in a transaction).
   */
  upsertBatch(records: RawDownloadRecord[]): void {
    if (records.length === 0) return;

    const db = getDb();
    // Skip the UPDATE entirely when the new CSV is byte-for-byte identical to
    // what we already have — preserves the original downloaded_at/run_id for
    // audit and avoids unnecessary writes.
    const stmt = db.prepare(`
      INSERT INTO raw_downloads
        (product_id, panel, snapshot_date, period_days, label, filename, content, content_hash, downloaded_at, run_id)
      VALUES
        (@product_id, @panel, @snapshot_date, @period_days, @label, @filename, @content, @content_hash, @downloaded_at, @run_id)
      ON CONFLICT(product_id, panel, snapshot_date, period_days, label) DO UPDATE SET
        filename=excluded.filename,
        content=excluded.content,
        content_hash=excluded.content_hash,
        downloaded_at=excluded.downloaded_at,
        run_id=excluded.run_id
      WHERE raw_downloads.content_hash IS NULL OR raw_downloads.content_hash != excluded.content_hash
    `);

    const tx = db.transaction((rows: RawDownloadRecord[]) => {
      for (const row of rows) {
        stmt.run({
          ...row,
          content_hash: row.content_hash ?? crypto.createHash('sha256').update(row.content).digest('hex'),
          run_id: row.run_id ?? null,
          filename: row.filename ?? null,
        });
      }
    });

    tx(records);
  },

  /**
   * Find all raw CSVs for a specific panel snapshot (one week).
   */
  findBySnapshot(product_id: string, panel: string, snapshot_date: string): RawDownloadRecord[] {
    return getDb()
      .prepare('SELECT * FROM raw_downloads WHERE product_id=? AND panel=? AND snapshot_date=? ORDER BY label')
      .all(product_id, panel, snapshot_date) as RawDownloadRecord[];
  },

  /**
   * Summary: CSV count per week per panel (for data integrity checks).
   */
  getWeekSummary(product_id?: string): Array<{ snapshot_date: string; panel: string; csv_count: number }> {
    const sql = product_id
      ? 'SELECT snapshot_date, panel, COUNT(*) as csv_count FROM raw_downloads WHERE product_id=? GROUP BY snapshot_date, panel ORDER BY snapshot_date, panel'
      : 'SELECT snapshot_date, panel, COUNT(*) as csv_count FROM raw_downloads GROUP BY snapshot_date, panel ORDER BY snapshot_date, panel';

    return product_id
      ? getDb().prepare(sql).all(product_id) as any[]
      : getDb().prepare(sql).all() as any[];
  },
};
