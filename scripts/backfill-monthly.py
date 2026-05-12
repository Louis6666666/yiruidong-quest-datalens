#!/usr/bin/env python3
"""Backfill monthly KPI snapshots for every product.

Per the 2026-05-08 data framework: month-granularity views must read from
backend KPIs scraped with NATURAL-MONTH date ranges (Meta dedupes within
the selected window, so summing 4 weekly snapshots != 1 monthly snapshot
for non-additive metrics like MAU / retained / arppu).

What this script does:

  1. Logs in as the script-bot operator (creds in data/script-credentials.txt).
  2. Enumerates every (product, year, month) tuple from the product's
     earliest weekly snapshot through the LAST FULLY COMPLETE month
     (today's month is excluded — partial-month KPIs would be misleading).
  3. For each tuple, calls POST /api/scrape/run with
        dateRange = { startDate: YYYY-MM-01, endDate: <last day of month> }
     The worker writes the snapshot with snapshot_date=<last day> and
     period_days=<days in month>, into the same panel_* tables that hold
     weekly rows. UNIQUE(product_id, snapshot_date, period_days) keeps
     monthly rows distinct from the existing weekly ones.
  4. Idempotent: a (product, month) tuple whose monthly row already exists
     is skipped unless --force is passed.

Run:
  python3 scripts/backfill-monthly.py            # default
  python3 scripts/backfill-monthly.py --force    # re-scrape even if present
  python3 scripts/backfill-monthly.py --product 6743334779111805    # one only
"""

import argparse
import json
import os
import sqlite3
import sys
import time
import urllib.request
import urllib.error
import urllib.parse
from calendar import monthrange
from datetime import date, datetime
from pathlib import Path

ROOT = Path('/Users/xutailang/Projects/quest-datalens')
API = 'http://localhost:4001/api'
DB_PATH = ROOT / 'data' / 'datalens.sqlite'
CREDS_PATH = ROOT / 'data' / 'script-credentials.txt'
LOG_PATH = ROOT / 'logs' / f'backfill-monthly-{datetime.now().strftime("%Y%m%d-%H%M%S")}.log'
INTER_PRODUCT_SLEEP_SEC = int(os.environ.get('MONTHLY_BACKFILL_INTER_PRODUCT_SLEEP_SEC', '900'))
STOP_ON_PARTIAL = os.environ.get('MONTHLY_BACKFILL_STOP_ON_PARTIAL', '1').strip().lower() not in ('0', 'false', 'no')

PANEL_TABLES_BY_TYPE = {
    'paid':          ['panel_overview', 'panel_funnel', 'panel_revenue', 'panel_addon_content', 'panel_engagement'],
    'free_iap':      ['panel_overview', 'panel_funnel', 'panel_revenue', 'panel_addon_content', 'panel_engagement'],
    'free_referral': ['panel_overview', 'panel_funnel', 'panel_engagement'],
}


def now() -> str:
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def load_creds() -> tuple[str, str]:
    """Read SCRIPT_OPERATOR_EMAIL/PASSWORD from data/script-credentials.txt."""
    if not CREDS_PATH.exists():
        sys.exit(f'missing {CREDS_PATH} — run setup to create script-bot account first')
    creds = {}
    for line in CREDS_PATH.read_text().splitlines():
        if '=' in line:
            k, v = line.split('=', 1)
            creds[k.strip()] = v.strip()
    email = creds.get('SCRIPT_OPERATOR_EMAIL') or os.environ.get('SCRIPT_OPERATOR_EMAIL')
    password = creds.get('SCRIPT_OPERATOR_PASSWORD') or os.environ.get('SCRIPT_OPERATOR_PASSWORD')
    if not email or not password:
        sys.exit('SCRIPT_OPERATOR_EMAIL / SCRIPT_OPERATOR_PASSWORD missing')
    return email, password


def http_post(url: str, body: dict, cookie: str | None = None, timeout: int = 900) -> tuple[int, dict, str]:
    headers = {'Content-Type': 'application/json'}
    if cookie:
        headers['Cookie'] = cookie
    data = json.dumps(body).encode('utf-8')
    req = urllib.request.Request(url, data=data, headers=headers, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            text = resp.read().decode('utf-8')
            set_cookie = resp.headers.get('Set-Cookie', '')
            return resp.status, json.loads(text) if text else {}, set_cookie
    except urllib.error.HTTPError as e:
        text = e.read().decode('utf-8') if e else ''
        try:
            body = json.loads(text) if text else {}
        except Exception:
            body = {'raw': text}
        return e.code, body, ''


def http_get(url: str, cookie: str | None = None, timeout: int = 30) -> tuple[int, dict]:
    headers = {}
    if cookie:
        headers['Cookie'] = cookie
    req = urllib.request.Request(url, headers=headers, method='GET')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            text = resp.read().decode('utf-8')
            return resp.status, json.loads(text) if text else {}
    except urllib.error.HTTPError as e:
        text = e.read().decode('utf-8') if e else ''
        try:
            body = json.loads(text) if text else {}
        except Exception:
            body = {'raw': text}
        return e.code, body


def wait_until_scraper_ready(cookie: str, emit) -> bool:
    while True:
        code, body = http_get(f'{API}/scrape/scheduler', cookie=cookie)
        if code != 200:
            emit(f'scheduler readiness check failed: http={code} body={str(body)[:200]}')
            return False
        cooldown = body.get('cooldown') or {}
        worker = body.get('worker') or {}
        if cooldown.get('active'):
            remaining_ms = int(cooldown.get('remainingMs') or 0)
            sleep_secs = max(60, int(remaining_ms / 1000) + 60)
            emit(f'cooldown active before monthly scrape; sleeping {sleep_secs}s')
            time.sleep(sleep_secs)
            continue
        if body.get('running') or worker.get('running'):
            emit('scraper already running before monthly scrape; sleeping 300s')
            time.sleep(300)
            continue
        return True


def login(email: str, password: str) -> str:
    """Returns the qd_session cookie value or exits."""
    code, body, set_cookie = http_post(f'{API}/users/login', {'email': email, 'password': password})
    if code != 200 or not body.get('ok'):
        sys.exit(f'login failed: http {code} body={body}')
    # Extract just the qd_session=...; from Set-Cookie header.
    parts = [p.strip() for p in set_cookie.split(';')]
    for p in parts:
        if p.startswith('qd_session='):
            return p
    sys.exit(f'login response missing qd_session cookie: {set_cookie}')


def enumerate_months(start: date, end: date) -> list[tuple[int, int]]:
    """Inclusive list of (year, month) tuples between start and end."""
    result = []
    y, m = start.year, start.month
    while (y, m) <= (end.year, end.month):
        result.append((y, m))
        m += 1
        if m > 12:
            m = 1
            y += 1
    return result


def month_bounds(year: int, month: int) -> tuple[date, date]:
    last_day = monthrange(year, month)[1]
    return date(year, month, 1), date(year, month, last_day)


def last_complete_month_end(today: date) -> date:
    """The last day of the previous calendar month (current month is partial)."""
    y, m = today.year, today.month - 1
    if m == 0:
        m = 12
        y -= 1
    return date(y, m, monthrange(y, m)[1])


def product_earliest_month(db: sqlite3.Connection, product_id: str) -> date | None:
    r = db.execute(
        "SELECT MIN(snapshot_date) FROM panel_overview WHERE product_id=? AND period_days=7",
        (product_id,),
    ).fetchone()
    if not r or not r[0]:
        return None
    sd = date.fromisoformat(r[0])
    return date(sd.year, sd.month, 1)


def has_monthly_row(db: sqlite3.Connection, product_id: str, ptype: str,
                    snapshot_date: str, period_days: int) -> bool:
    """Has EVERY relevant panel_* table got a monthly row for this product+month?

    Returns True only when all panels for this product type have at least one
    row at (snapshot_date, period_days). If any panel is missing — e.g., the
    overview landed but the cooldown blocked the funnel — return False so
    a re-run picks the month back up.
    """
    tables = PANEL_TABLES_BY_TYPE.get(ptype, [])
    if not tables:
        return False
    for table in tables:
        # funnel is keyed also by attribution; we count the month "done" when
        # at least one attribution row is present (the cutoff guard skips
        # last-touch for old months by design).
        row = db.execute(
            f"SELECT 1 FROM {table} WHERE product_id=? AND snapshot_date=? AND period_days=? LIMIT 1",
            (product_id, snapshot_date, period_days),
        ).fetchone()
        if not row:
            return False
    return True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--product', help='Only this product id')
    parser.add_argument('--force', action='store_true', help='Re-scrape months that already have rows')
    parser.add_argument('--dry-run', action='store_true', help='Print plan, do not call API')
    args = parser.parse_args()

    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row

    products = list(db.execute("SELECT id, name, product_type FROM products ORDER BY name"))
    if args.product:
        products = [p for p in products if p['id'] == args.product]
        if not products:
            sys.exit(f'no product with id {args.product}')

    today = date.today()
    last_month_end = last_complete_month_end(today)

    # Group missing months by product. Each product becomes ONE HTTP call to
    # /scrape/run with productDateRanges=[{productId, dateRanges:[18 months]}].
    # The worker then iterates panel-major × date-major within a single
    # browser session — no reopening, no inter-batch idle. Per-product,
    # already-persisted months get resume-skipped at row level inside the
    # worker, so we always pass ALL months and the worker decides what to do.
    plan_by_product = []
    for p in products:
        earliest = product_earliest_month(db, p['id'])
        if not earliest:
            print(f'skip {p["name"]}: no weekly snapshots in DB')
            continue
        ranges = []
        all_months = list(enumerate_months(earliest, last_month_end))
        missing_months = []
        for y, m in all_months:
            ms, me = month_bounds(y, m)
            period_days = (me - ms).days + 1
            snapshot_iso = me.isoformat()
            already = has_monthly_row(db, p['id'], p['product_type'], snapshot_iso, period_days)
            if not already or args.force:
                missing_months.append((y, m, ms.isoformat(), me.isoformat()))
                ranges.append({'startDate': ms.isoformat(), 'endDate': me.isoformat(),
                               'label': f'{y}-{m:02d}'})
        if ranges:
            plan_by_product.append({
                'pid': p['id'], 'name': p['name'], 'ptype': p['product_type'],
                'ranges': ranges, 'missing_months': missing_months,
            })

    total_months = sum(len(p['ranges']) for p in plan_by_product)
    print(f'plan: {len(plan_by_product)} products, {total_months} (product × month) total')
    for p in plan_by_product:
        first_label = p['missing_months'][0]
        last_label = p['missing_months'][-1]
        print(f'  {p["name"]:<22} {len(p["ranges"]):>2} months ({first_label[0]}-{first_label[1]:02d} .. {last_label[0]}-{last_label[1]:02d})')

    if args.dry_run or not plan_by_product:
        return 0

    LOG_PATH.parent.mkdir(exist_ok=True)
    log = LOG_PATH.open('a', buffering=1)

    def emit(msg: str) -> None:
        line = f'[{now()}] {msg}'
        print(line, flush=True)
        log.write(line + '\n')

    emit(f'monthly backfill start: {len(plan_by_product)} products / {total_months} months; log={LOG_PATH.name}')

    email, password = load_creds()
    cookie = login(email, password)
    emit(f'logged in as {email}')

    ok = 0
    fail = 0
    for i, p in enumerate(plan_by_product, start=1):
        if not wait_until_scraper_ready(cookie, emit):
            fail += 1
            break

        label = f'{p["name"]:<22} ({len(p["ranges"])} months in 1 session)'
        start = time.time()
        body = {
            'productIds': [p['pid']],
            'productDateRanges': [{'productId': p['pid'], 'dateRanges': p['ranges']}],
        }
        code, resp, _ = http_post(f'{API}/scrape/run', body, cookie=cookie, timeout=4 * 3600)
        dur = round(time.time() - start, 1)
        if code == 401:
            emit(f'  [{i}/{len(plan_by_product)}] {label} → 401, re-login')
            cookie = login(email, password)
            code, resp, _ = http_post(f'{API}/scrape/run', body, cookie=cookie, timeout=4 * 3600)
            dur = round(time.time() - start, 1)
        # 429 cooldown means Meta says "stop". Do not retry inside the same
        # process; leave the remaining months for the next operator run after
        # cooldown/protected-recovery has settled.
        if code == 429 and isinstance(resp.get('cooldown'), dict):
            remaining_ms = resp['cooldown'].get('remainingMs', 0) or 0
            emit(f'  [{i}/{len(plan_by_product)}] {label} → 429 cooldown ({remaining_ms}ms), stopping this run')
            fail += 1
            break
        if code == 200 and resp.get('ok') and resp.get('data'):
            run = resp['data'][0] if resp['data'] else {}
            status = run.get('status', '?')
            panels_ok = run.get('panelsOk', '?')
            panels_total = run.get('panelsTotal', '?')
            emit(f'  [{i}/{len(plan_by_product)}] {label} → {status.upper()} ({panels_ok}/{panels_total} panel-runs, {dur}s = {round(dur/60,1)}min)')
            if status == 'success':
                ok += 1
            else:
                fail += 1
                if status == 'partial' and STOP_ON_PARTIAL:
                    emit('partial monthly scrape; stopping this run so the missing tuple can be inspected/retried without hammering Meta')
                    break
        else:
            emit(f'  [{i}/{len(plan_by_product)}] {label} → FAILED http={code} ({dur}s) resp={str(resp)[:300]}')
            fail += 1
            break

        if i < len(plan_by_product) and INTER_PRODUCT_SLEEP_SEC > 0:
            emit(f'inter-product cooldown sleep {INTER_PRODUCT_SLEEP_SEC}s before next monthly scrape')
            time.sleep(INTER_PRODUCT_SLEEP_SEC)
    emit(f'monthly backfill done: {ok}/{len(plan_by_product)} products OK, {fail} failed')
    log.close()
    return 0 if fail == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
