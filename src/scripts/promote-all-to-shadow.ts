/**
 * One-time backfill: promote all existing panel_* rows into shadow_timeseries.
 * Safe to re-run (idempotent via ON CONFLICT DO UPDATE).
 *
 * Usage: npx ts-node -r tsconfig-paths/register src/scripts/promote-all-to-shadow.ts
 */
import '../config/database';
import { promoteAll } from '../workers/promoter';

promoteAll().then(({ promoted, errors }) => {
  console.log(`Done. promoted=${promoted} errors=${errors}`);
  process.exit(errors > 0 ? 1 : 0);
}).catch(err => {
  console.error(err);
  process.exit(1);
});
