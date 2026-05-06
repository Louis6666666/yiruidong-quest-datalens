#!/usr/bin/env python3
"""Run QuestDataLens backfill ticks continuously until the queue drains.

This wrapper does not edit queue/state. backfill-tick.ts owns those files.
It only runs the tick, reads state/queue for progress, and sends Telegram updates.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path('/Users/xutailang/Projects/quest-datalens')
QUEUE = ROOT / 'data/backfill_queue.json'
STATE = ROOT / 'data/backfill_state.json'
LOG_DIR = ROOT / 'logs'
CHAT_ID = '7687633849'
ENV_PATH = Path('/Users/xutailang/.hermes/.env')
CMD = ['npx', 'ts-node', '-r', 'tsconfig-paths/register', 'src/scripts/backfill-tick.ts']

# ── Long-task safety knobs (postmortem 2026-04-29: > 180-min ticks had 0%
# success rate; consecutive ticks with no break accumulate Meta session
# pressure even when individual ticks pass). Defaults are calibrated to the
# empirically-safe < 60-min-per-tick band combined with explicit decompression
# between ticks. Override via env if a future run needs different pacing.
#
#   MAX_TICKS_PER_RUN     — soft cap; wrapper exits cleanly after this many
#                           successful ticks so Meta session fully decompresses
#                           before the next wrapper invocation. Default 6 ticks
#                           × default 6 weeks/tick = 36 weeks per run, ~4-5h.
#   INTER_TICK_SLEEP_SEC  — wait after each successful tick before the next.
#                           Tick-internal pacing is panel/product/week-scoped;
#                           this is the inter-tick "human walked away" pause.
MAX_TICKS_PER_RUN = int(os.environ.get('BACKFILL_MAX_TICKS_PER_RUN', '6'))
INTER_TICK_SLEEP_SEC = int(os.environ.get('BACKFILL_INTER_TICK_SLEEP_SEC', '600'))


def load_env_token() -> str | None:
    token = os.environ.get('TELEGRAM_BOT_TOKEN')
    if token:
        return token
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text().splitlines():
            m = re.match(r'^TELEGRAM_BOT_TOKEN=(.*)$', line.strip())
            if m:
                return m.group(1).strip().strip('"').strip("'")
    return None


TOKEN = load_env_token()


def now() -> str:
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S %z')


def read_json(path: Path, default):
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


DISABLE_TG = os.environ.get('BACKFILL_DISABLE_TELEGRAM', '').strip() in ('1', 'true', 'yes')


def send_tg(text: str) -> None:
    if DISABLE_TG:
        # Operator opted out — log only, do not contact Telegram API.
        print(f'[{now()}] tg-disabled: {text}', flush=True)
        return
    if not TOKEN:
        print(f'[{now()}] telegram token missing; message not sent: {text}', flush=True)
        return
    data = urllib.parse.urlencode({'chat_id': CHAT_ID, 'text': text}).encode()
    url = f'https://api.telegram.org/bot{TOKEN}/sendMessage'
    try:
        with urllib.request.urlopen(url, data=data, timeout=20) as resp:
            resp.read()
    except Exception as e:
        print(f'[{now()}] telegram send failed: {e}', flush=True)


def progress_summary() -> tuple[int, int, str | None, dict, dict | None]:
    q = read_json(QUEUE, [])
    s = read_json(STATE, {})
    completed = s.get('completed') or []
    return len(q), len(completed), (q[0].get('label') if q else None), s, (completed[-1] if completed else None)


def verify_db_coverage() -> tuple[int, str]:
    """Run verifyBackfillCoverage and return (exit_code, one-line summary).

    exit_code: 0=no gaps, 1=gaps present, 2=script error.
    summary: per-product 'name: weeks=N gaps=N' joined with semicolons.
    The wrapper must surface DB-layer truth before declaring 'complete' — see
    docs/backfill-postmortem-2026-04-29.md §4.1.
    """
    cmd = ['npx', 'ts-node', '-r', 'tsconfig-paths/register',
           'src/scripts/verifyBackfillCoverage.ts', '--json']
    try:
        proc = subprocess.run(cmd, cwd=str(ROOT), text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              timeout=120)
    except Exception as e:
        return 2, f'verifier subprocess error: {e}'

    try:
        # Strip leading log lines (logger.info from getDb) before the JSON body.
        body = proc.stdout
        brace = body.find('{')
        payload = json.loads(body[brace:]) if brace >= 0 else {}
        rows = payload.get('summary') or []
        parts = [f'{r.get("name", r.get("productId", "?"))}: weeks={r.get("weeks", 0)} gaps={r.get("gaps", 0)}' for r in rows]
        summary_line = '; '.join(parts) if parts else '(no products)'
    except Exception as e:
        summary_line = f'(parse error: {e}; raw tail: {(proc.stdout or "")[-200:]})'

    return proc.returncode, summary_line


def main() -> int:
    LOG_DIR.mkdir(exist_ok=True)
    run_log = LOG_DIR / f'continuous-backfill-{datetime.now().strftime("%Y%m%d-%H%M%S")}.log'
    q_len, done, head, _, _ = progress_summary()
    send_tg(f'QuestDataLens continuous backfill started. Remaining={q_len}, completed={done}, head={head}. No cron wait between weeks.')
    print(f'[{now()}] continuous backfill start; remaining={q_len}, completed={done}, head={head}', flush=True)

    with run_log.open('a', buffering=1) as log:
        log.write(f'[{now()}] continuous backfill start; remaining={q_len}, completed={done}, head={head} max_ticks={MAX_TICKS_PER_RUN} inter_tick_sleep={INTER_TICK_SLEEP_SEC}s\n')
        tick_no = 0
        successful_ticks = 0
        while True:
            q_len_before, done_before, head_before, state_before, _ = progress_summary()
            if q_len_before == 0:
                vrc, vsum = verify_db_coverage()
                status = 'COMPLETE' if vrc == 0 else ('GAPS PRESENT' if vrc == 1 else 'VERIFIER ERROR')
                msg = (f'QuestDataLens backfill {status}. '
                       f'Queue=0, completed={done_before}, last_tick_at={state_before.get("last_tick_at")}\n'
                       f'DB coverage: {vsum}')
                send_tg(msg)
                log.write(f'[{now()}] {msg}\n')
                # Always exit 0 from the completion path: work is genuinely done
                # (queue drained / tick reported empty). DB gaps are informational
                # for the operator, not a retry signal — re-running won't help if
                # the gap is e.g. legitimate panel_zero (product had no data yet).
                return 0

            tick_no += 1
            log.write(f'\n[{now()}] tick {tick_no} start: head={head_before}, remaining={q_len_before}, completed={done_before}\n')
            start = time.time()
            proc = subprocess.run(CMD, cwd=str(ROOT), text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            duration_min = round((time.time() - start) / 60, 1)
            if proc.stdout:
                log.write(proc.stdout)
            if proc.stderr:
                log.write('\n--- stderr ---\n' + proc.stderr + '\n')
            log.write(f'[{now()}] tick {tick_no} exit={proc.returncode}, duration_min={duration_min}\n')

            q_len_after, done_after, head_after, state_after, last_completed = progress_summary()
            tail = ''
            if proc.stdout:
                tail = proc.stdout.strip().splitlines()[-1][:500]
            elif proc.stderr:
                tail = proc.stderr.strip().splitlines()[-1][:500]

            if proc.returncode == 0:
                successful_ticks += 1
                label = (last_completed or {}).get('label', head_before)
                msg = (
                    f'QuestDataLens backfill tick complete: {label}\n'
                    f'Duration: {duration_min} min ({successful_ticks}/{MAX_TICKS_PER_RUN} this run)\n'
                    f'Completed: {done_after}\n'
                    f'Remaining: {q_len_after}\n'
                    f'Next head: {head_after}'
                )
                send_tg(msg)

                # Soft cap: end this wrapper invocation cleanly so the Meta
                # session can fully decompress before the next run. The queue
                # is durable; restarting the wrapper picks up where we left.
                # MAX_TICKS_PER_RUN=0 disables the cap entirely — wrapper runs
                # continuously until queue drains. Use this when total wall
                # time (e.g. 14-20h) is acceptable in one shot; the inter-tick
                # sleep already provides per-tick decompression.
                if q_len_after > 0 and MAX_TICKS_PER_RUN > 0 and successful_ticks >= MAX_TICKS_PER_RUN:
                    vrc, vsum = verify_db_coverage()
                    pause_msg = (
                        f'QuestDataLens backfill SESSION END (max {MAX_TICKS_PER_RUN} ticks reached).\n'
                        f'Completed this run: {successful_ticks} ticks. Queue remaining: {q_len_after}. Next head: {head_after}.\n'
                        f'DB coverage: {vsum}\n'
                        f'Restart wrapper to continue.'
                    )
                    send_tg(pause_msg)
                    log.write(f'[{now()}] {pause_msg}\n')
                    return 0

                # Inter-tick decompression. Skip if queue is now empty (next
                # iteration will hit the empty-queue branch and exit).
                if q_len_after > 0 and INTER_TICK_SLEEP_SEC > 0:
                    log.write(f'[{now()}] inter-tick sleep {INTER_TICK_SLEEP_SEC}s before tick {tick_no + 1}\n')
                    time.sleep(INTER_TICK_SLEEP_SEC)
                continue

            if proc.returncode == 4:
                vrc, vsum = verify_db_coverage()
                status = 'COMPLETE' if vrc == 0 else ('GAPS PRESENT' if vrc == 1 else 'VERIFIER ERROR')
                msg = (f'QuestDataLens backfill {status}. '
                       f'Completed={done_after}, queue={q_len_after}, last_tick_at={state_after.get("last_tick_at")}\n'
                       f'DB coverage: {vsum}')
                send_tg(msg)
                log.write(f'[{now()}] {msg}\n')
                # Always exit 0 from the completion path: work is genuinely done
                # (queue drained / tick reported empty). DB gaps are informational
                # for the operator, not a retry signal — re-running won't help if
                # the gap is e.g. legitimate panel_zero (product had no data yet).
                return 0

            if proc.returncode == 2:
                skips = state_after.get('consecutive_skip_count')
                msg = f'QuestDataLens continuous backfill paused by SKIPPED condition. Remaining={q_len_after}, head={head_after}, consecutive_skip_count={skips}. Last: {tail}'
                send_tg(msg)
                return 2

            if proc.returncode == 3:
                failures = state_after.get('failures') or {}
                attempts = failures.get(head_before)
                msg = f'QuestDataLens backfill week failed but retryable: {head_before}, attempts={attempts}, remaining={q_len_after}. Retrying immediately. Last: {tail}'
                send_tg(msg)
                continue

            if proc.returncode == 5:
                failures = state_after.get('failures') or {}
                msg = f'QuestDataLens backfill GIVE_UP: head={head_before}, failures={failures}. Remaining={q_len_after}. Last: {tail}'
                send_tg(msg)
                return 5

            msg = f'QuestDataLens backfill ERROR exit={proc.returncode}: head={head_before}, remaining={q_len_after}. Last: {tail}'
            send_tg(msg)
            return proc.returncode or 1


if __name__ == '__main__':
    raise SystemExit(main())
