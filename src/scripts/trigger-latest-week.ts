/**
 * trigger-latest-week — one-shot manual trigger of the production
 * scheduled-scrape path (ScrapingWorker.run with default options).
 *
 *   npx ts-node -r tsconfig-paths/register --transpile-only src/scripts/trigger-latest-week.ts
 *
 * Equivalent to what the weekly scheduler / POST /api/scrape/trigger does,
 * but bypasses the JWT auth requirement. Scrapes the latest complete natural
 * week (Mon-Sun) for ALL products × all 5 panels in production priority
 * order (overview → engagement → revenue → funnel → addon).
 */

import { ScrapingWorker } from '@workers/scrapingWorker';
import { registerAllScrapers } from '@workers/register';
import { logger } from '@config/logger';

async function main(): Promise<void> {
  // The dev server registers scrapers at boot; standalone scripts must too.
  registerAllScrapers();
  // Optional subset for parallel-probe tests: PRODUCT_ID=a,b runs only those products.
  const productIds = process.env.PRODUCT_ID
    ? process.env.PRODUCT_ID.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;
  const scope = productIds ? `productIds=[${productIds.join(',')}]` : 'all products';
  logger.info(`[trigger-latest-week] starting ScrapingWorker.run — latest natural week × ${scope}`);
  const start = Date.now();
  try {
    const results = await ScrapingWorker.run({ productIds });
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    logger.info(`[trigger-latest-week] complete in ${elapsed}s — ${results.length} products processed`);
    for (const r of results) {
      const ok = r.panels.filter(p => p.status === 'ok').length;
      const partial = r.panels.filter(p => p.status === 'partial').length;
      const failed = r.panels.filter(p => p.status === 'failed').length;
      const skipped = r.panels.filter(p => p.status === 'skipped').length;
      console.log(`  ${r.productId}: ok=${ok} partial=${partial} failed=${failed} skipped=${skipped}`);
    }
  } catch (err) {
    logger.error(`[trigger-latest-week] failed: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

main().then(() => process.exit(0)).catch(err => {
  console.error(err);
  process.exit(1);
});
