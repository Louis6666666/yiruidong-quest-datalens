# QuestDataLens Worklog

Last updated: 2026-04-20

## Current Goal

Build the Meta Quest analytics scraper and backend data model around the first-priority Lethal Animal validation flow.

The current validation target is product `23963943953294730` (Lethal Animal) for the complete natural week `2026-04-06` to `2026-04-12`.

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

- Overview mapping is still heuristic. It needs validation against captured dashboard JSON and/or direct DOM text extraction.
- CSV button indexing is fragile and should be validated against the live Meta dashboard for each panel.
- Funnel `event surface` has not yet been validated end to end.
- Engagement retention currently maps weekly seven-day retention as the primary stored retention payload; monthly/thirty-day CSVs are downloaded but not fully represented in the typed schema.
- Frontend reverse presentation page is not implemented in this backend repo.

## Verification

- `npm run build` passed on 2026-04-20 after the current backend changes.

## Next Steps

1. Apply migrations locally and confirm `panel_funnel` has `UNIQUE(product_id, snapshot_date, period_days, attribution)`.
2. Start backend and confirm auth status.
3. Run Lethal Animal scrape for `2026-04-06` to `2026-04-12`.
4. Inspect saved CSV captures and persisted panel API output.
5. Fix panel-specific CSV mapping based on real headers and values.
