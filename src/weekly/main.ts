/**
 * Weekly app CLI entry. Runs in isolation from the launchd scheduler — usage:
 *
 *   ts-node -r tsconfig-paths/register src/weekly/main.ts
 *   ts-node -r tsconfig-paths/register src/weekly/main.ts --product 6743334779111805
 *   ts-node -r tsconfig-paths/register src/weekly/main.ts \
 *       --product 6743334779111805 --start 2026-05-11 --end 2026-05-17
 *
 * Multiple --product flags accumulate. Omitting --product runs all 12.
 * Omitting --start/--end picks the prior complete week per @meta/urls.
 *
 * Writes go to the production panel_* tables. To dry-test without DB writes,
 * point DB_PATH at a sandbox sqlite file before invoking.
 */

import { runWeekly, type WeeklyRunOptions } from './orchestrator';

function parseArgs(argv: string[]): WeeklyRunOptions {
  const out: WeeklyRunOptions = {};
  const productIds: string[] = [];
  const panels: string[] = [];
  const funnelAttrs: ('last-touch surface' | 'event surface')[] = [];
  let start: string | undefined;
  let end: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === '--product' && next) { productIds.push(next); i += 1; }
    else if (a === '--start' && next) { start = next; i += 1; }
    else if (a === '--end' && next) { end = next; i += 1; }
    else if (a === '--panel' && next) {
      for (const p of next.split(',').map(s => s.trim()).filter(Boolean)) panels.push(p);
      i += 1;
    } else if (a === '--funnel-attribution' && next) {
      // Accept "last-touch" / "last" / "last-touch surface" / "event" / "event surface"
      for (const raw of next.split(',').map(s => s.trim()).filter(Boolean)) {
        const norm = raw.toLowerCase();
        if (norm.startsWith('last')) funnelAttrs.push('last-touch surface');
        else if (norm.startsWith('event')) funnelAttrs.push('event surface');
      }
      i += 1;
    }
  }
  if (productIds.length) out.productIds = productIds;
  if (panels.length) out.panels = panels;
  if (funnelAttrs.length) out.funnelAttributions = funnelAttrs;
  if (start && end) out.dateRange = { startDate: start, endDate: end };
  return out;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const results = await runWeekly(opts);
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(
    results.map(r => ({
      productId: r.productId,
      productName: r.productName,
      status: r.status,
      panels: `${r.panels.filter(p => p.success).length}/${r.panels.length}`,
      durationMs: r.totalDurationMs,
    })),
    null,
    2,
  ));
}

main().catch(err => {
  // eslint-disable-next-line no-console
  console.error('[weekly] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
