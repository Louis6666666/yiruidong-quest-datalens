import fs from 'fs';
import { getDb, closeDb } from '@config/database';

type Row = Record<string, unknown>;

const SNAPSHOT_PATH = process.argv[2] || 'data/remote-api-snapshot-20260605.json';

const PANEL_TABLES: Record<string, string> = {
  overview: 'panel_overview',
  funnel: 'panel_funnel',
  revenue: 'panel_revenue',
  addon_content: 'panel_addon_content',
  engagement: 'panel_engagement',
};

function dbValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (Array.isArray(value) || (value && typeof value === 'object')) {
    return JSON.stringify(value);
  }
  return value;
}

function tableColumns(table: string): string[] {
  return (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .map(col => col.name)
    .filter(name => name !== 'created_at')
    .filter(name => table === 'products' || name !== 'id');
}

function upsertRows(table: string, rows: Row[], conflictCols: string[]): number {
  if (!rows.length) return 0;

  const columns = tableColumns(table);
  const writable = columns.filter(col => rows.some(row => row[col] !== undefined));
  const conflict = conflictCols.filter(col => writable.includes(col));
  const updateCols = writable.filter(col => !conflict.includes(col));
  if (!conflict.length) {
    throw new Error(`No conflict columns available for ${table}`);
  }

  const onConflict = updateCols.length
    ? `DO UPDATE SET\n      ${updateCols.map(col => `${col}=excluded.${col}`).join(',\n      ')}`
    : 'DO NOTHING';

  const sql = `
    INSERT INTO ${table} (${writable.join(', ')})
    VALUES (${writable.map(col => `@${col}`).join(', ')})
    ON CONFLICT(${conflict.join(', ')}) ${onConflict}
  `;
  const stmt = getDb().prepare(sql);
  const tx = getDb().transaction((batch: Row[]) => {
    for (const row of batch) {
      const params = Object.fromEntries(writable.map(col => [col, dbValue(row[col])]));
      stmt.run(params);
    }
  });
  tx(rows);
  return rows.length;
}

function main() {
  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8')) as {
    products: Row[];
    histories: Record<string, Record<string, Row[]>>;
  };

  const productRows = snapshot.products.map(product => ({
    ...product,
    scraper_flags: dbValue(product.scraper_flags),
  }));
  const productCount = upsertRows('products', productRows, ['id']);

  const counts: Record<string, number> = { products: productCount };
  for (const [panel, table] of Object.entries(PANEL_TABLES)) {
    const rows = Object.values(snapshot.histories)
      .flatMap(byPanel => byPanel[panel] || []);
    const conflict = panel === 'funnel'
      ? ['product_id', 'snapshot_date', 'period_days', 'attribution']
      : ['product_id', 'snapshot_date', 'period_days'];
    counts[panel] = upsertRows(table, rows, conflict);
  }

  console.log(JSON.stringify({ ok: true, source: SNAPSHOT_PATH, counts }, null, 2));
}

try {
  main();
} finally {
  closeDb();
}
