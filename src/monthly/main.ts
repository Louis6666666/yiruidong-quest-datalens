/**
 * Monthly app entry. Not yet wired — production monthly still flows through
 * src/workers/scheduler.ts → ScrapingWorker.run with period_days inferred
 * from the date range.
 */

import { runMonthly } from './orchestrator';

async function main(): Promise<void> {
  await runMonthly();
}

main().catch(err => {
  // eslint-disable-next-line no-console
  console.error('[monthly] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
