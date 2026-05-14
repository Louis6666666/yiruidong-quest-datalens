import express from 'express';
import path from 'path';
import { env } from '@config/env';
import { logger } from '@config/logger';
import { runMigrations } from '@config/migrate';
import { closeDb } from '@config/database';
import { closeBrowser } from '@scraper/browser';
import { registerAllScrapers } from '@workers/register';
import { startWeeklyScheduler } from '@workers/scheduler';
import { runStartupCleanup, scheduleDailyCleanup } from '@services/startupCleanup';
import { backupNow, pruneOldBackups, scheduleDailyBackup } from '@services/sqliteBackup';
import apiRouter from '@routes/index';

const app = express();

// Disable ETag for app-level responses (res.json/res.send). Without this,
// Express auto-generates a weak ETag on every JSON response — browsers cache
// it and send If-None-Match on the next request, Express returns 304 with an
// empty body, and the frontend's `if (!meRes.ok) throw` treats 304 as a hard
// failure (since fetch `ok` only covers 200–299). Static files keep their
// own ETag handling via express.static.
app.set('etag', false);

// CORS — allow all origins in dev
app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health check
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'quest-datalens-backend', env: env.NODE_ENV });
});

// /api responses are user-specific and auth-gated — never cache them. This
// also guards against any client/CDN that ignores the ETag-disable above.
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// API routes
app.use('/api', apiRouter);

// Serve frontend static files — ../frontend works from both src/ (ts-node) and dist/ (compiled)
const FRONTEND_DIR = path.resolve(__dirname, '../frontend');
app.use(express.static(FRONTEND_DIR));

// SPA fallback — serve index.html for non-API routes
app.get('*', (_req, res) => {
  res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
});

// Global error handler
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error('Unhandled error', { message: err.message, stack: err.stack });
  res.status(500).json({ ok: false, error: 'Internal server error' });
});

async function main() {
  try {
    // Run DB migrations on startup
    runMigrations();

    // Reconcile zombie collection_runs + clean expired user_sessions before
    // anything else inspects DB state — the scheduler trusts collection_runs
    // to decide whether a run is in progress.
    runStartupCleanup();
    scheduleDailyCleanup();

    // Take an initial SQLite backup on boot (no-op if today's already exists
    // because the file overwrites cleanly — same date stamp same name) and
    // schedule daily thereafter. Hot backup uses better-sqlite3 .backup()
    // so it's safe alongside live reads/writes.
    void backupNow().then(() => pruneOldBackups());
    scheduleDailyBackup();

    // Register all panel scrapers
    registerAllScrapers();
    logger.info('Panel scrapers registered');

    // Start weekly auto-collection scheduler
    startWeeklyScheduler();

    const HOST = '0.0.0.0';
    const server = app.listen(env.PORT, HOST, () => {
      logger.info(`QuestDataLens backend listening on http://${HOST}:${env.PORT}`);
      logger.info(`  GET  /health`);
      logger.info(`  POST /api/auth/login`);
      logger.info(`  GET  /api/auth/status`);
      logger.info(`  GET  /api/products`);
      logger.info(`  GET  /api/products/:id`);
      logger.info(`  GET  /api/panels/:productId/all`);
      logger.info(`  GET  /api/panels/:productId/:panel`);
      logger.info(`  POST /api/scrape/run`);
      logger.info(`  POST /api/scrape/backfill`);
    });

    // Historical backfill uses POST /api/scrape/run synchronously. Product-first
    // batches can run for hours, so keep the HTTP socket open well beyond a
    // single product batch. The tick script still enforces its own timeout.
    server.requestTimeout = 12 * 60 * 60_000;
    server.headersTimeout = 12 * 60 * 60_000 + 60_000;
    server.timeout = 12 * 60 * 60_000;

    // Graceful shutdown
    const { stopWeeklyScheduler } = await import('@workers/scheduler');
    const shutdown = async (signal: string) => {
      logger.info(`${signal} received, shutting down...`);
      stopWeeklyScheduler();
      server.close(async () => {
        await closeBrowser();
        closeDb();
        process.exit(0);
      });
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  } catch (err) {
    logger.error('Startup failed', { error: String(err) });
    process.exit(1);
  }
}

main();
