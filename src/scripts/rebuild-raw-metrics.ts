import { closeDb, getDb } from '@config/database';
import { runMigrations } from '@config/migrate';
import { logger } from '@config/logger';
import { projectEngagementToRaw, projectFunnelToRaw, projectRevenueToRaw } from '@services/rawMetricProjector';

function parseJson(value: unknown): unknown {
  if (!value || typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function hydrate(row: Record<string, unknown>, jsonFields: string[]): Record<string, unknown> {
  const out = { ...row };
  for (const field of jsonFields) out[field] = parseJson(row[field]);
  return out;
}

async function main(): Promise<void> {
  runMigrations();
  const db = getDb();
  db.prepare('DELETE FROM raw_additive_metrics').run();
  db.prepare('DELETE FROM raw_snapshot_metrics').run();
  db.prepare('DELETE FROM funnel_attribution_status').run();

  let funnel = 0;
  let revenue = 0;
  let engagement = 0;

  const funnelRows = db.prepare('SELECT * FROM panel_funnel').all() as Record<string, unknown>[];
  for (const row of funnelRows) {
    projectFunnelToRaw(hydrate(row, ['ts_funnel']) as any);
    funnel += 1;
  }

  const revenueRows = db.prepare('SELECT * FROM panel_revenue').all() as Record<string, unknown>[];
  for (const row of revenueRows) {
    projectRevenueToRaw(hydrate(row, [
      'ts_total_revenue',
      'ts_app_sales_revenue',
      'ts_copies_sold',
      'ts_addon_revenue',
    ]) as any);
    revenue += 1;
  }

  const engagementRows = db.prepare('SELECT * FROM panel_engagement').all() as Record<string, unknown>[];
  for (const row of engagementRows) {
    projectEngagementToRaw(hydrate(row, ['ts_active_users', 'ts_growth', 'ts_time_spent']) as any);
    engagement += 1;
  }

  const additiveCount = (db.prepare('SELECT COUNT(*) AS count FROM raw_additive_metrics').get() as { count: number }).count;
  const snapshotCount = (db.prepare('SELECT COUNT(*) AS count FROM raw_snapshot_metrics').get() as { count: number }).count;
  const attributionCount = (db.prepare('SELECT COUNT(*) AS count FROM funnel_attribution_status').get() as { count: number }).count;
  logger.info(`[raw-rebuild] projected panel rows funnel=${funnel} revenue=${revenue} engagement=${engagement}`);
  logger.info(`[raw-rebuild] raw rows additive=${additiveCount} snapshot=${snapshotCount} attribution_status=${attributionCount}`);
}

main()
  .catch(err => {
    console.error('[raw-rebuild] fatal:', err instanceof Error ? err.stack ?? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
