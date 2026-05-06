/**
 * reconcileStaleCollectionRuns — find collection_runs rows still marked
 * `running` long after the worker that created them died, and (with --apply)
 * mark them `failed` with a stale-marker error message.
 *
 * Why this exists: `CollectionRunModel.complete()` only fires from the worker.
 * If the worker process is killed mid-scrape (dev-server respawn, ctrl-C,
 * crash), the row stays `running` forever. Downstream tooling that filters by
 * `status='running'` to detect "is anything in flight" then gives wrong
 * answers — see the postmortem §4.4 for the 11 leftover rows that confused
 * the readiness check.
 *
 * SAFETY: defaults to dry-run. To actually update the DB, pass --apply.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/reconcileStaleCollectionRuns.ts
 *   npx ts-node -r tsconfig-paths/register src/scripts/reconcileStaleCollectionRuns.ts --apply
 *   npx ts-node -r tsconfig-paths/register src/scripts/reconcileStaleCollectionRuns.ts --threshold-min=180 --apply
 *
 * Default threshold: 120 min. A real scrape never legitimately runs that long
 * (max product batch ≈ 45 min); anything older is mechanically dead.
 */

import { getDb } from '@config/database';

interface CliArgs {
  apply: boolean;
  thresholdMin: number;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { apply: false, thresholdMin: 120 };
  for (const a of argv.slice(2)) {
    if (a === '--apply') out.apply = true;
    else if (a.startsWith('--threshold-min=')) {
      const v = Number(a.slice('--threshold-min='.length));
      if (!Number.isFinite(v) || v <= 0) {
        process.stderr.write(`Invalid --threshold-min: ${a}\n`);
        process.exit(2);
      }
      out.thresholdMin = v;
    } else {
      process.stderr.write(`Unknown arg: ${a}\n`);
      process.exit(2);
    }
  }
  return out;
}

interface StaleRow {
  id: string;
  product_id: string;
  started_at: string;
  ageMin: number;
}

function findStale(thresholdMin: number): StaleRow[] {
  const db = getDb();
  const rows = db.prepare(
    `SELECT id, product_id, started_at FROM collection_runs WHERE status = 'running'`,
  ).all() as Array<{ id: string; product_id: string; started_at: string }>;

  const now = Date.now();
  const stale: StaleRow[] = [];
  for (const r of rows) {
    const startedMs = new Date(r.started_at).getTime();
    if (!Number.isFinite(startedMs)) continue;
    const ageMin = (now - startedMs) / 60_000;
    if (ageMin >= thresholdMin) {
      stale.push({ ...r, ageMin: Math.round(ageMin) });
    }
  }
  return stale;
}

function main(): number {
  const args = parseArgs(process.argv);
  const stale = findStale(args.thresholdMin);

  if (stale.length === 0) {
    process.stdout.write(
      `No stale running rows older than ${args.thresholdMin}m. Nothing to do.\n`,
    );
    return 0;
  }

  process.stdout.write(
    `Found ${stale.length} stale running row(s) (threshold ${args.thresholdMin}m):\n`,
  );
  for (const r of stale) {
    process.stdout.write(`  ${r.id}  product=${r.product_id}  started=${r.started_at}  age=${r.ageMin}m\n`);
  }

  if (!args.apply) {
    process.stdout.write(`\nDry-run only. Re-run with --apply to mark these failed.\n`);
    return 0;
  }

  const db = getDb();
  const now = new Date().toISOString();
  const update = db.prepare(
    `UPDATE collection_runs
       SET status = 'failed',
           completed_at = ?,
           error = COALESCE(error, '') || (CASE WHEN error IS NULL OR error = '' THEN '' ELSE ' | ' END) || ?
     WHERE id = ? AND status = 'running'`,
  );
  const marker = `stale-running reconciled (age >= ${args.thresholdMin}m, no completion)`;
  let updated = 0;
  const tx = db.transaction((rows: StaleRow[]) => {
    for (const r of rows) {
      const res = update.run(now, marker, r.id);
      updated += res.changes;
    }
  });
  tx(stale);
  process.stdout.write(`\nApplied: marked ${updated} row(s) failed.\n`);
  return 0;
}

process.exit(main());
