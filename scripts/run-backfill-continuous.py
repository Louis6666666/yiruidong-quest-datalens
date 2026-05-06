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


def send_tg(text: str) -> None:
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


def main() -> int:
    LOG_DIR.mkdir(exist_ok=True)
    run_log = LOG_DIR / f'continuous-backfill-{datetime.now().strftime("%Y%m%d-%H%M%S")}.log'
    q_len, done, head, _, _ = progress_summary()
    send_tg(f'QuestDataLens continuous backfill started. Remaining={q_len}, completed={done}, head={head}. No cron wait between weeks.')
    print(f'[{now()}] continuous backfill start; remaining={q_len}, completed={done}, head={head}', flush=True)

    with run_log.open('a', buffering=1) as log:
        log.write(f'[{now()}] continuous backfill start; remaining={q_len}, completed={done}, head={head}\n')
        tick_no = 0
        while True:
            q_len_before, done_before, head_before, state_before, _ = progress_summary()
            if q_len_before == 0:
                msg = f'QuestDataLens backfill complete. Completed={done_before}, queue=0, last_tick_at={state_before.get("last_tick_at")}'
                send_tg(msg)
                log.write(f'[{now()}] {msg}\n')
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
                label = (last_completed or {}).get('label', head_before)
                msg = (
                    f'QuestDataLens backfill week complete: {label}\n'
                    f'Duration: {duration_min} min\n'
                    f'Completed: {done_after}\n'
                    f'Remaining: {q_len_after}\n'
                    f'Next head: {head_after}'
                )
                send_tg(msg)
                continue

            if proc.returncode == 4:
                msg = f'QuestDataLens backfill complete. Completed={done_after}, queue={q_len_after}, last_tick_at={state_after.get("last_tick_at")}'
                send_tg(msg)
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
