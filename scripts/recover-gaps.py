#!/usr/bin/env python3
"""Re-scrape weeks where the original backfill missed funnel / engagement data.

Reads /tmp/recovery-batches.json (built by the analyst) and walks through it
sequentially, calling the local backend's /api/scrape/run with one (product,
panels, week) tuple at a time. Logs progress to a per-run log file plus the
shared logs/recovery-gaps.log so the operator can tail and verify mid-run.

The script is idempotent at the row level (the worker upserts), so re-running
on a half-finished list re-attempts the same weeks and skips the ones that
already landed.

Run:
    python3 scripts/recover-gaps.py
"""
import json
import time
import sys
import urllib.request
import urllib.error
from datetime import datetime
from pathlib import Path

ROOT = Path('/Users/xutailang/Projects/quest-datalens')
BATCHES = Path('/tmp/recovery-batches.json')
LOG = ROOT / 'logs' / f'recovery-gaps-{datetime.now().strftime("%Y%m%d-%H%M%S")}.log'
SUMMARY = ROOT / 'logs' / 'recovery-gaps.log'
API = 'http://localhost:4001/api/scrape/run'


def now():
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def post_scrape(batch):
    body = json.dumps({
        'productIds': [batch['pid']],
        'panels': batch['panels'],
        'dateRange': {'startDate': batch['startDate'], 'endDate': batch['endDate']},
    }).encode('utf-8')
    req = urllib.request.Request(API, data=body, headers={'Content-Type': 'application/json'}, method='POST')
    # No hard timeout — Meta-side load can push a single panel-week to 5+ min;
    # we'd rather wait than restart a slow-but-progressing scrape.
    with urllib.request.urlopen(req, timeout=900) as resp:
        return json.loads(resp.read().decode('utf-8'))


def main() -> int:
    if not BATCHES.exists():
        print(f'missing {BATCHES} — run the work-list builder first', file=sys.stderr)
        return 2
    batches = json.loads(BATCHES.read_text())
    LOG.parent.mkdir(exist_ok=True)
    log = LOG.open('a', buffering=1)
    summary = SUMMARY.open('a', buffering=1)

    def emit(msg):
        line = f'[{now()}] {msg}'
        print(line, flush=True)
        log.write(line + '\n')
        summary.write(line + '\n')

    emit(f'recovery start: {len(batches)} batches; log={LOG.name}')
    ok = 0
    fail = 0
    for i, b in enumerate(batches, start=1):
        label = f"{b['name']:<22} {b['endDate']} {b['panels']}"
        start = time.time()
        try:
            res = post_scrape(b)
        except urllib.error.URLError as e:
            emit(f'  [{i}/{len(batches)}] {label} → ERROR url: {e}')
            fail += 1
            continue
        except Exception as e:
            emit(f'  [{i}/{len(batches)}] {label} → ERROR exc: {e}')
            fail += 1
            continue
        dur = round(time.time() - start, 1)
        if res.get('ok') and res.get('data') and res['data'][0].get('status') == 'success':
            run = res['data'][0]
            emit(f'  [{i}/{len(batches)}] {label} → OK ({run.get("panelsOk")}/{run.get("panelsTotal")} panels, {dur}s, run_id={run.get("runId")[:8]})')
            ok += 1
        else:
            emit(f'  [{i}/{len(batches)}] {label} → FAILED ({dur}s) raw={res}')
            fail += 1
    emit(f'recovery done: {ok}/{len(batches)} OK, {fail} failed')
    log.close()
    summary.close()
    return 0 if fail == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
