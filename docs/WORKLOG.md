# QuestDataLens Worklog

Last updated: 2026-05-06

## Current Goal

Backend scrape + storage + frontend display loop is feature-complete for the
4 tracked products. Next thread is the ML / statistical decision system —
see `docs/ml-model-discussion-2026-05-06.md`.

## Coverage (verified 2026-05-06)

| Product | Type | Weeks | Range |
|---------|------|------:|-------|
| Pixel Dungeon | paid | 78 | 2024-11-10 → 2026-05-03 |
| Dungeon Free | free_referral | 78 | 2024-11-10 → 2026-05-03 |
| Lethal Animal | free_iap | 20 | 2025-12-21 → 2026-05-03 |
| Animal Battlegrounds | free_iap | 20 | 2025-12-21 → 2026-05-03 |

The 20-week products are at full available history (those titles launched
2025-12-21). Funnel double-attribution (`event surface` + `last-touch
surface`) is populated for every eligible week; pre-2025-11-11 last-touch
weeks are skipped at the orchestration level (Meta has no real data before
that cutoff).

## Recovery Notes

The previous Codex session stopped because the conversation context became very large and pre-sampling remote compaction failed. Keep durable context in this file and avoid relying on chat history.

## ML Model Discussion

The current pre-implementation discussion for the data-driven diagnosis, attribution, and revenue forecasting system is recorded in:

- `docs/ml-model-discussion-2026-05-06.md`

Continue from that note before starting implementation. The focus is traditional machine learning / statistical modeling, not using an LLM to process the metric data.

## Implemented Backend Shape

- Express + TypeScript backend under `src/`.
- SQLite migrations under `migrations/`.
- Product/auth routes are present.
- Panel API routes are present:
  - `GET /api/panels/:productId/all`
  - `GET /api/panels/:productId/history?panel=...`
  - per-panel latest/history endpoints.
- Scrape trigger route is present:
  - `POST /api/scrape/run`
- Registered panels:
  - `overview`
  - `funnel`
  - `revenue`
  - `addon_content`
  - `engagement`

## Data Architecture

Panel storage is split into one table per product analytics page:

- `panel_overview`
- `panel_funnel`
- `panel_revenue`
- `panel_addon_content`
- `panel_engagement`
- `collection_runs`

The current model stores repeated chart/table payloads as JSON columns. This keeps the MVP schema compact while preserving enough structure for frontend reverse presentation.

## Scraper Strategy

- Overview: page/network JSON capture fallback, because the current understanding is no reliable CSV exists.
- Funnel: CSV download first, JSON capture fallback.
- Revenue: CSV download first, JSON capture fallback.
- Add-on Content: CSV download first, JSON capture fallback.
- User Engagement: CSV download first, JSON capture fallback.

CSV captures are written under `data/captures/csv/`.

## Important Requirements

- All analytics pages must use the same global date range.
- Default date range is the previous complete natural week.
- Manual date range is now supported through:
  - `.env`: `SCRAPER_START_DATE=YYYY-MM-DD`, `SCRAPER_END_DATE=YYYY-MM-DD`
  - `POST /api/scrape/run` body: `dateRange: { startDate, endDate }`
- Funnel has an additional global page setting: Attribution.
- Funnel attribution can now be passed through `funnelAttributions`.
- `panel_funnel` uniqueness includes `attribution`, so `last-touch surface` and `event surface` can be stored for the same product/week without overwriting each other.

Example scrape body:

```json
{
  "productIds": ["23963943953294730"],
  "panels": ["funnel", "revenue", "addon_content", "engagement"],
  "dateRange": {
    "startDate": "2026-04-06",
    "endDate": "2026-04-12"
  },
  "funnelAttributions": ["last-touch surface"]
}
```

## Known Gaps

- CSV button indexing is fragile by design — Meta's dashboard layout could
  shift at any time. Mitigation is the raw_downloads archive: if mapping
  breaks, panel tables can be rebuilt from the archive.
- Meta's banner warned legacy (non-real-time) funnel data stops updating
  after 2026-05-02. Verified 2026-05-06 that 2026-05-03 scrape returned
  fresh week-over-week values; loose monitor going forward.

## Verification (2026-05-06)

- `npm run build` passes (tsc clean).
- `npm test` runs 13 node:test specs (chartUtils + periodHeader + backfillPlanner + panelAggregator), all green.
- Engagement retention: all 4 columns (weekly_7d, weekly_30d, monthly_7d,
  monthly_30d) populated 100% across all weeks (was previously a known gap).
- Scheduler: last 16 daily runs (4 products × 4 days) all `success`.

## Next Steps

The data plumbing is done. The next major thread is ML / statistical
decision design — answer the 6 open questions in
`docs/ml-model-discussion-2026-05-06.md` before any implementation starts.
