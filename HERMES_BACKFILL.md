# Hermes Handoff — QuestDataLens Historical Backfill

> Self-contained ops manual. You (Hermes) are receiving a long-running but
> mostly-idle task: drain a queue of ~21 missing weeks of analytics data for
> two Meta Horizon Store products. Each tick = at most one week of work.
> Most of your job is **wait, check, decide whether to fire**, not scrape.

## What you're doing

Every 25–30 min during the user's daytime hours, run **one tick** of
`src/scripts/backfill-tick.ts`. The script:

1. Reads `data/backfill_queue.json` (FIFO of weeks to scrape).
2. Checks the local backend at `http://localhost:4001` — health, no run in
   progress, no rate-limit cooldown active.
3. If ready, POSTs the queue head to `/api/scrape/run` (synchronous; takes
   ~5–15 min per week per product).
4. On success: pops from the queue, appends to `state.completed`, writes both
   files atomically.
5. On rate-limit / cooldown: leaves entry, exits — backend's own cooldown
   mechanism will hold off subsequent ticks via the readiness check.
6. On other failure: increments `state.failures[label]`. After 3 attempts
   on the same label, the script exits with code 5 (give up, alert human).

You do **not** need to know anything about Playwright, Meta Horizon Store,
SQLite, or the panel scrapers. The backend handles all of that. You're a
glorified `cron` line with retry bookkeeping.

## Prerequisites the user has guaranteed

- The user's MacBook stays awake during firing windows.
- The backend is running at `http://localhost:4001` (started via `npm run dev`
  from `/Users/xutailang/Projects/quest-datalens`).
- A valid Meta session cookie is loaded (`data/cookies.json`).
- Working directory when running the tick: `/Users/xutailang/Projects/quest-datalens`.

If any of these break, `checkReady()` will fail and the tick will simply skip.
After **8 consecutive skips** (~3.5 hours of "not ready"), notify the user —
something is wrong on their side.

## Suggested cron registration

```
CronCreate({
  name: "QuestDataLens backfill tick",
  schedule: "7,32,57 9-21 * * *",   // every 25 min, 09:07–21:57 local
  prompt: <see "Tick prompt template" below>,
  durable: true   // even if not honored by current runtime, set it anyway
})
```

**Why 25 min, not 5 or 60?**
- A single week takes ~5–15 min wallclock. 25 min spacing leaves comfortable
  headroom while still draining ~21 weeks in roughly one day of firing.
- 9am–9pm only: keeps activity inside the user's normal browser-use hours so
  the scraping looks like ordinary human dashboard activity to Meta.

## Tick prompt template

```
You are running one tick of the QuestDataLens backfill. Do exactly this:

1. cd /Users/xutailang/Projects/quest-datalens
2. Run: npx ts-node -r tsconfig-paths/register src/scripts/backfill-tick.ts
3. Capture the exit code.

Interpret the exit code:
  0 (DONE)     — one week scraped successfully. Do nothing else. Wait for next tick.
  2 (SKIPPED)  — backend not ready / cooldown active. Read state.json:
                 if consecutive_skip_count >= 8, PushNotification to user with
                 the last log line as the reason. Otherwise do nothing.
  3 (FAILED)   — week failed but will retry. Do nothing — next tick handles it.
  4 (EMPTY)    — queue drained. PushNotification user "QuestDataLens backfill
                 complete: N weeks done over Mh wallclock". Then CronDelete
                 yourself and stop.
  5 (GIVE_UP)  — same week failed 3+ times. PushNotification with the failing
                 label and last error. CronDelete yourself.
  1 (ERROR)    — script bug or filesystem issue. PushNotification with stderr.
                 CronDelete yourself.

Do NOT explore the repo. Do NOT modify queue/state files yourself — the
script owns them. Do NOT inspect the SQLite DB. Just run the command, read
the exit code, decide notify vs. quiet.
```

Keep that prompt short — Hermes ticks should be cheap.

## Files you touch

| Path | Owner | Purpose |
|---|---|---|
| `data/backfill_queue.json` | tick script writes | FIFO of remaining weeks |
| `data/backfill_state.json` | tick script writes | bookkeeping (completed, failures, skip counter) |
| `src/scripts/backfill-tick.ts` | source — do not modify | the worker |
| `data/cookies.json` | the user / login script | Meta session — don't touch |

You do **not** modify queue or state directly. If something looks wrong (e.g.
duplicate entries, stale `started_at`), tell the user.

## Initial state at handoff

- Queue length: **21 weeks** (mix of single- and dual-product entries)
- State: `started_at: null` (will be set on first successful tick)
- Estimated wallclock to drain: ~6–10 hours of firing window
  (≈9 successful ticks per day × ~12 min/tick avg + skips)

## Useful one-shot commands the user might ask you to run

```bash
# Queue length
jq 'length' data/backfill_queue.json

# Completed count + last completion
jq '{done: (.completed|length), last: (.completed|last)}' data/backfill_state.json

# Failure summary
jq '.failures' data/backfill_state.json

# Force a manual tick now
cd /Users/xutailang/Projects/quest-datalens \
  && npx ts-node -r tsconfig-paths/register src/scripts/backfill-tick.ts; echo "exit=$?"

# Pause: just CronDelete your job. Resume: re-register with the same prompt.
```

## What success looks like

```
data/backfill_queue.json  →  []
data/backfill_state.json  →  completed: 21 entries, failures: {}, last_tick_at: <recent>
```

PushNotification fired. Cron deleted. Done.

## What you should NEVER do

- Don't edit queue/state JSON files by hand — the tick script owns them.
- Don't rebuild dependencies, restart the backend, or run `npm install`.
- Don't run the underlying scraper directly (`/api/scrape/backfill` etc.) —
  that bypasses the per-week cooldown checks and re-introduces the rate-limit
  problem this whole design exists to avoid.
- Don't try to "speed it up" by firing more often. Meta's rate limit is the
  binding constraint, not the cron cadence.
- Don't widen the firing window past 9pm or before 9am. Looks botty.

## Escalate to human

PushNotification (and self-`CronDelete` if listed below) when:

- Exit 4: queue drained — happy path. Notify, then delete yourself.
- Exit 5: same week failed 3+ times — notify with label + error, delete yourself.
- Exit 1: unexpected error — notify with stderr, delete yourself.
- Exit 2 with `consecutive_skip_count >= 8`: backend or cookies likely broken —
  notify, but **don't** delete yourself; user may fix the backend and want you
  to keep going.

That's it. Read this once, register the cron, then stay quiet until it matters.
