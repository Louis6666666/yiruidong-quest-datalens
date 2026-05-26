/**
 * Lifecycle CLI entry.
 *
 *   ts-node -r tsconfig-paths/register src/lifecycle/main.ts \
 *     --product 6743334779111805 --start 2024-11-04 --end 2026-05-17
 *
 * Or after build:
 *   node dist/lifecycle/main.js --product <id> --start <YYYY-MM-DD> --end <YYYY-MM-DD>
 *
 * Not yet implemented — currently throws so accidental invocation is obvious.
 */

import { runLifecycle, type LifecycleOptions } from './orchestrator';

function parseArgs(argv: string[]): LifecycleOptions {
  const out: Partial<LifecycleOptions> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === '--product' && next) { out.productId = next; i += 1; }
    else if (a === '--start' && next) { out.startDate = next; i += 1; }
    else if (a === '--end' && next) { out.endDate = next; i += 1; }
    else if (a === '--granularity' && next) {
      if (next === 'weekly' || next === 'monthly' || next === 'mixed') out.granularity = next;
      i += 1;
    }
  }
  if (!out.productId || !out.startDate || !out.endDate) {
    throw new Error('lifecycle/main: --product <id> --start <YYYY-MM-DD> --end <YYYY-MM-DD> required');
  }
  return out as LifecycleOptions;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  await runLifecycle(opts);
}

main().catch(err => {
  // eslint-disable-next-line no-console
  console.error('[lifecycle] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
