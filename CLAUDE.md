# QuestDataLens — Project Documentation

## Overview

QuestDataLens is a data collection and analytics dashboard for Meta Horizon Store (Quest) products. It scrapes analytics data from the Meta Developer Dashboard via Playwright browser automation, stores it in SQLite, and serves a single-page frontend for visualization.

**Tracked products** (org `110983131488797`):
- Lethal Animal — `23963943953294730` (free_iap)
- Dungeon Free — `7766928490091147` (free_referral)
- Pixel Dungeon — `6743334779111805` (paid)

## Tech Stack

- **Backend:** Node.js + Express + TypeScript
- **Database:** SQLite via `better-sqlite3` (file: `data/datalens.sqlite`)
- **Scraper:** Playwright (headless Chromium) for browser automation
- **Frontend:** Single HTML file (`frontend/index.html`) with Tailwind CSS + Chart.js (CDN)
- **Dev server:** `ts-node-dev --respawn --exit-child` (hot reload on save — saves during a long-running scrape will kill the worker)
- **Path aliases:** `@config/*`, `@models/*`, `@routes/*`, `@services/*`, `@scraper/*`, `@workers/*` (see `tsconfig.json`)

## Quick Start

```bash
npm install
npx playwright install chromium

# Copy .env.example → .env, fill in META_EMAIL / META_PASSWORD
cp .env.example .env

# First-time login (opens browser for manual Meta login, saves cookies)
npx ts-node -r tsconfig-paths/register src/scripts/manual-login.ts

# Start dev server (port defaults to 3001, actually runs on 4001 via .env)
npm run dev

# Frontend: http://localhost:4001
```

## Project Structure

```
quest-datalens/
├── frontend/
│   └── index.html              # SPA frontend (Tailwind + Chart.js)
├── migrations/
│   ├── 001_initial.sql          # Products, auth_sessions, collection_runs
│   ├── 002_panel_redesign.sql   # 5 panel tables (overview, funnel, revenue, addon_content, engagement)
│   ├── 003–005_*.sql            # Schema fixes & retention datasets
│   ├── 006_panel_kpis.sql       # Adds kpis JSON column to revenue/engagement/addon_content
│   ├── 007_scheduler_config.sql # Scheduler auto-collection config (single-row)
│   ├── 008_raw_downloads.sql    # Raw CSV archive table
│   ├── 009_paid_product.sql     # Adds paid product type
│   ├── 010_addon_first_time_entitlements.sql # First-time entitlements column
│   └── 011_engagement_growth_scalars.sql # Engagement growth scalar columns
├── src/
│   ├── index.ts                 # Express app entry point
│   ├── config/
│   │   ├── database.ts          # SQLite connection (better-sqlite3, WAL mode)
│   │   ├── env.ts               # Environment variables with defaults
│   │   ├── logger.ts            # Winston logger
│   │   └── migrate.ts           # Auto-migration runner (reads migrations/ dir)
│   ├── models/                  # Database CRUD (one file per table)
│   │   ├── rawDownloadModel.ts  # ★ Raw CSV archive (upsertBatch, findBySnapshot, getWeekSummary)
│   │   ├── revenueModel.ts      # panel_revenue
│   │   ├── engagementModel.ts   # panel_engagement
│   │   ├── addonContentModel.ts # panel_addon_content
│   │   ├── funnelModel.ts       # panel_funnel
│   │   ├── overviewModel.ts     # panel_overview
│   │   ├── schedulerConfigModel.ts # scheduler_config (single-row, id=1)
│   │   ├── collectionRunModel.ts   # collection_runs
│   │   ├── productModel.ts      # products
│   │   └── authSessionModel.ts  # auth_sessions
│   ├── routes/
│   │   ├── auth.ts              # POST /api/auth/login, GET /api/auth/status
│   │   ├── products.ts          # CRUD /api/products
│   │   ├── panels.ts            # GET /api/panels/:productId/:panel
│   │   └── scrape.ts            # POST /api/scrape/run, /backfill, /trigger; GET|PUT /api/scrape/scheduler
│   ├── scraper/
│   │   ├── analyticsCsvClient.ts # ★ Core: opens analytics pages, downloads CSVs, scrapes KPIs
│   │   ├── csvUtils.ts          # CSV parser (parseCsv, parseInteger, parseMoney, parsePercent)
│   │   ├── browser.ts           # Playwright browser/context lifecycle
│   │   ├── cookieManager.ts     # Load/save cookies from disk
│   │   ├── dashboardClient.ts   # Dashboard JSON capture fallback
│   │   └── loginScraper.ts      # Automated Meta login
│   ├── services/
│   │   ├── authService.ts       # Auth session management
│   │   └── productService.ts    # Product CRUD service
│   ├── types/
│   │   └── panels.ts            # All TypeScript interfaces (Product, Panel*, KPI, etc.)
│   ├── workers/
│   │   ├── scrapingWorker.ts    # ★ Main orchestrator: auth → browser → scrape → persist
│   │   ├── persister.ts         # ★ Saves raw CSVs to archive, then parsed data to panel tables
│   │   ├── scheduler.ts         # setTimeout-based auto-collection scheduler
│   │   ├── registry.ts          # Panel scraper registry
│   │   ├── register.ts          # Registers all 5 panel scrapers
│   │   ├── types.ts             # PanelScraper interface, PanelScrapeResult
│   │   └── panels/
│   │       ├── revenueScraper.ts
│   │       ├── engagementScraper.ts
│   │       ├── addonContentScraper.ts
│   │       ├── funnelScraper.ts
│   │       ├── overviewScraper.ts
│   │       ├── csvMappers.ts    # CSV content → structured data transforms
│   │       └── shared.ts        # Shared scraper utilities
│   └── scripts/
│       ├── manual-login.ts      # Interactive Meta login to save cookies
│       ├── import-chrome-cookies.ts # Import cookies from Chrome
│       ├── backfill-raw-downloads.ts # One-time: disk CSV → raw_downloads table
│       └── (other inspection/debug scripts)
└── data/                        # gitignored runtime data
    ├── datalens.sqlite          # Main database
    ├── cookies.json             # Meta session cookies
    ├── captures/csv/{date}/     # Downloaded CSV files (organized by snapshot_date)
    └── screenshots/             # Debug screenshots from scraper
```

## Data Architecture

### Two-Layer Storage Design

```
Meta Horizon Store (platform)
        │
        ▼  Playwright downloads CSV files
   raw_downloads table              ← Layer 1: Raw Archive (immutable original data)
        │
        ▼  csvMappers parse CSV text → structured objects
   panel_* tables                   ← Layer 2: Display Layer (queryable, rebuildable)
        │
        ▼  API serves JSON
   Frontend (charts, KPI cards)
```

**Layer 1 — `raw_downloads`:** Stores the complete text of every CSV downloaded from the platform. Keyed by `(product_id, panel, snapshot_date, period_days, label)`. This data is never modified after insertion — it serves as a permanent archive. If parsing logic changes, display tables can be rebuilt from raw data.

**Layer 2 — `panel_*` tables:** Stores parsed, structured data for frontend consumption. Each panel has its own table with scalar columns (totals, rates) and JSON columns (time series arrays). These tables can be regenerated from Layer 1.

### Data Flow (per scrape)

```
ScrapingWorker.run()
  → for each product:
      → for each panel scraper:
          1. Open analytics page in browser (with date range in URL)
          2. Scrape KPI values from DOM (scrapeChartKpi)
          3. Click "Download CSV" buttons → save to disk + hold in memory
          4. Return PanelScrapeResult { data (parsed), downloads (raw CSVs) }
          5. persister.persistPanelData():
             a. Archive raw CSVs → raw_downloads table (Layer 1)
             b. Upsert parsed data → panel_* table (Layer 2)
```

### Date Range Model

- Data is organized in **natural weeks** (Monday–Sunday)
- `snapshot_date` = the Sunday ending the week (e.g., `2026-04-19` for Apr 13–19)
- `period_days` = 7 for weekly data, 28 for legacy monthly snapshots
- `getAnalyticsDateRange()` in `analyticsCsvClient.ts` computes the previous complete week by default
- UNIQUE constraints use `(product_id, snapshot_date, period_days)` — upsert is idempotent

### Current Data Coverage

- **Range:** 2024-W47 (2024-11-18) through current — see `data/backfill_state.json` for the authoritative completed list
- **5 panels:** overview, funnel, revenue, addon_content, engagement
- **Raw CSVs** archived in `raw_downloads` — query `SELECT COUNT(*) FROM raw_downloads;` for current count
- **KPIs** available for revenue, engagement, addon_content (scraped from DOM)

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check |
| POST | `/api/auth/login` | Trigger Meta login |
| GET | `/api/auth/status` | Check auth session status |
| GET | `/api/products` | List all products |
| GET | `/api/products/:id` | Get product by ID |
| GET | `/api/panels/:productId/:panel` | Get panel data (snapshots array) |
| GET | `/api/panels/:productId/all` | Get all panels for a product |
| POST | `/api/scrape/run` | Run scrape for specific panels/products/dateRange |
| POST | `/api/scrape/backfill` | Backfill historical data (splits into weekly runs) |
| POST | `/api/scrape/trigger` | Trigger incremental collection (latest complete week) |
| GET | `/api/scrape/scheduler` | Get scheduler status & config |
| PUT | `/api/scrape/scheduler` | Update scheduler config |
| GET | `/api/scrape/runs` | Get collection run history |

### Key Request Bodies

**POST /api/scrape/run:**
```json
{
  "productIds": ["23963943953294730"],    // optional, default: all
  "panels": ["revenue", "engagement"],     // optional, default: all
  "dateRange": { "startDate": "2026-04-07", "endDate": "2026-04-13" },  // optional
  "funnelAttributions": ["last-touch surface", "event surface"]          // optional
}
```

**POST /api/scrape/backfill:**
```json
{
  "startDate": "2025-12-15",
  "endDate": "2026-01-18",
  "delayBetweenWeeksMs": 10000    // default 10s between weeks
}
```

**PUT /api/scrape/scheduler:**
```json
{
  "enabled": true,
  "mode": "weekly",        // "weekly" | "daily"
  "day_of_week": 1,        // 0=Sun, 1=Mon, ..., 6=Sat
  "hour": 3,
  "minute": 0
}
```

## Frontend

Single-page app at `frontend/index.html` with 4 tab views:

1. **Overview** — Lifetime metrics, ratings distribution, KPI cards
2. **Revenue** — Revenue/entitlements charts, addon breakdown, KPI cards
3. **Engagement** — Active users, time spent, growth, retention cohorts, KPI cards
4. **Add-on Content** — ARPU/ARPPU, entitlement sources, KPI cards

### Frontend Features

- **Date range picker** with week-based preset buttons
- **KPI cards** at top of each page (aggregated across selected date range)
- **Cross-week aggregation** (`aggregateKpis` in JS): Sum for revenue/counts, Average for ARPU/time, Latest for active users
- **"Sync Data" button** — triggers incremental collection for latest complete natural week
- **"Schedule" panel** — configure automatic weekly/daily data collection

### KPI Scraping

KPI values are scraped from the DOM at the top of each analytics chart section:
- `scrapeChartKpi()` in `analyticsCsvClient.ts` extracts text from `.x-chart-section` elements
- Uses `directText` (child text nodes) with fallback to `el.textContent` first line
- `parseKpiNumeric()` handles formats: `$5,678 USD`, `6,509 Entitlements`, `42 min`
- KPIs are stored as JSON arrays in the `kpis` column of panel tables

## Scraper Internals

### Panel Scraper Architecture

Each panel has a scraper implementing the `PanelScraper` interface:
```typescript
interface PanelScraper {
  name: PanelName;
  scrape(page: Page, product: Product, options?: PanelScrapeOptions): Promise<PanelScrapeResult>;
}
```

Primary path: CSV download → `csvMappers` parse → structured data
Fallback path: Dashboard API JSON capture (if CSV download fails)

### CSV Download Flow

1. `openAnalyticsPanel()` navigates to the correct dashboard page with date range in URL
2. `downloadXyzCsvs()` clicks each "Download CSV" button, captures the file
3. Files saved to `data/captures/csv/{snapshot_date}/{label}__{original_filename}`
4. CSV content held in `CsvDownload.content` for in-memory parsing
5. `mapXyzCsv()` functions parse CSV text into typed objects

### CSV Labels per Panel

| Panel | Labels (CSV count) |
|-------|--------------------|
| revenue | `revenue_total_revenue`, `revenue_app_entitlements`, `revenue_addon_revenue_usd`, `revenue_addon_entitlements`, `revenue_addon_items` (5) |
| engagement | `engagement_active_users_daily`, `engagement_growth_*` (5), `engagement_average_time_*` (2), `engagement_retention_*` (4) (12) |
| addon_content | `addon_time_series_*` (5), `addon_entitlement_sources`, `addon_items` (7) |
| funnel | `funnel_events_by_surface_*` (2), `funnel_time_series_*` (4), `funnel_conversion_*` (2), `funnel_wishlist_*` (1) (9) |
| overview | No CSV downloads (uses dashboard JSON capture) |

### Authentication

- Login via `src/scripts/manual-login.ts` (opens visible browser for manual login)
- Cookies saved to `data/cookies.json`
- Cookies loaded into Playwright context for each scrape session
- `AuthService.getStatus()` checks if cookies are valid before scraping

## Scheduler

- `src/workers/scheduler.ts` — setTimeout-chain pattern (not setInterval)
- Config persisted in `scheduler_config` table (single-row, `id=1`)
- Modes: `weekly` (specific day + time) or `daily` (specific time)
- Runs `ScrapingWorker.run({})` which defaults to previous complete natural week
- Started on server boot via `startWeeklyScheduler()`
- Frontend Schedule panel at top-right for user configuration

## Database Schema

### Key Tables

| Table | Purpose | UNIQUE constraint |
|-------|---------|-------------------|
| `raw_downloads` | Original CSV archive | `(product_id, panel, snapshot_date, period_days, label)` |
| `panel_revenue` | Revenue display data | `(product_id, snapshot_date, period_days)` |
| `panel_engagement` | Engagement display data | `(product_id, snapshot_date, period_days)` |
| `panel_addon_content` | Add-on content display data | `(product_id, snapshot_date, period_days)` |
| `panel_funnel` | Funnel display data | `(product_id, snapshot_date, period_days, attribution)` |
| `panel_overview` | Overview display data | `(product_id, snapshot_date, period_days)` |
| `scheduler_config` | Auto-collection schedule | `id=1` (singleton) |
| `collection_runs` | Scrape job history | — |
| `products` | Product registry | `id` |

### Migrations

Migrations auto-apply on server startup (`src/config/migrate.ts`). Files in `migrations/` are executed in alphabetical order. Applied migrations tracked in `_migrations` table.

## Useful Commands

```bash
# Dev server
npm run dev

# Run migrations only
npm run migrate

# Manual login (saves cookies)
npx ts-node -r tsconfig-paths/register src/scripts/manual-login.ts

# Backfill raw_downloads from disk CSV files
npx ts-node -r tsconfig-paths/register src/scripts/backfill-raw-downloads.ts

# Trigger incremental scrape (latest complete week)
curl -X POST http://localhost:4001/api/scrape/trigger

# Trigger scrape with specific date range
curl -X POST http://localhost:4001/api/scrape/run \
  -H 'Content-Type: application/json' \
  -d '{"dateRange":{"startDate":"2026-04-07","endDate":"2026-04-13"}}'

# Backfill multiple weeks
curl -X POST http://localhost:4001/api/scrape/backfill \
  -H 'Content-Type: application/json' \
  -d '{"startDate":"2025-12-15","endDate":"2026-01-18"}'

# Check data coverage
sqlite3 data/datalens.sqlite "SELECT snapshot_date, panel, COUNT(*) FROM raw_downloads GROUP BY snapshot_date, panel ORDER BY snapshot_date;"

# Check scheduler status
curl http://localhost:4001/api/scrape/scheduler
```

## Known Issues & Gotchas

1. **Dev server uses `ts-node-dev --respawn` (hot reload).** Saving any file under `src/` kills the running worker mid-scrape and restarts the process. Long backfills (Hermes ticks) should run against the compiled `npm run build && npm start` output, or be paused before code edits.

2. **Meta session cookies expire.** If scraping starts failing with auth errors, re-run `manual-login.ts` to refresh cookies.

3. **`toISOString()` shows UTC dates.** The backend uses local dates everywhere (`getFullYear/getMonth/getDate`). Don't use `toISOString()` for date comparisons — it can shift dates by timezone offset.

4. **Funnel has 2 attributions.** Each funnel scrape runs twice: `last-touch surface` and `event surface`. The `panel_funnel` table has `attribution` in its UNIQUE constraint.

5. **Overview panel has no CSVs.** It uses dashboard JSON API capture, not CSV downloads. It has no raw_downloads entries.

6. **DB file is `data/datalens.sqlite`**, not the empty `data/quest_datalens.db` (legacy from an earlier config change).

7. **Port is 4001** (set in `.env`), not the default 3001 in `.env.example`.

## Backfill handoff (Hermes)

The historical-data backfill (filling weeks Meta rate-limited us out of) is
delegated to an external scheduler. **Do not re-implement this.** See:

- `HERMES_BACKFILL.md` — full ops manual for the agent running the cron
- `src/scripts/backfill-tick.ts` — the per-tick worker (exit codes documented inside)
- `data/backfill_queue.json` — FIFO of remaining weeks (each: `{productIds, startDate, endDate, label}`)
- `data/backfill_state.json` — bookkeeping (completed, failures, skip counter)

If the user asks "what's left to backfill?", read those two JSON files —
do not re-derive from the SQLite DB or re-run discovery. If the user asks
to add new weeks, append to the queue file (FIFO, oldest first).

## Commit History

```
43bef64 feat: add raw CSV archive layer for data safety
45244a1 feat: KPI scraping, cards display, backfill, and scheduled auto-sync
6ce67d4 feat: complete dashboard with 5 analytics panels, scraper, and UI polish
e9e31b7 chore: gitignore + .env template
9964cf8 init: QuestDataLens project
```
