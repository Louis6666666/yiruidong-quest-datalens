#!/usr/bin/env python3
"""
Canary: single-panel × single-month × event-attribution scrape for monthly path
debugging. Defaults: Pixel Dungeon × 2026-03 × revenue.

Backend must be running on :4001 with SCRAPER_DEBUG_PAUSE_ON_ERROR=true so the
worker halts at the moment of failure for live browser inspection.

Usage:
  python3 scripts/canary-monthly-event.py
  python3 scripts/canary-monthly-event.py --panel funnel --product 7766928490091147 --start 2025-12-01 --end 2025-12-31
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CREDS_PATH = ROOT / 'data' / 'script-credentials.txt'
API = 'http://localhost:4001/api'


def load_creds() -> tuple[str, str]:
    if not CREDS_PATH.exists():
        sys.exit(f'missing {CREDS_PATH}')
    creds: dict[str, str] = {}
    for line in CREDS_PATH.read_text().splitlines():
        if '=' in line:
            k, v = line.split('=', 1)
            creds[k.strip()] = v.strip()
    email = creds.get('SCRIPT_OPERATOR_EMAIL')
    password = creds.get('SCRIPT_OPERATOR_PASSWORD')
    if not email or not password:
        sys.exit('SCRIPT_OPERATOR_EMAIL / SCRIPT_OPERATOR_PASSWORD missing')
    return email, password


def http(method: str, url: str, body: dict | None = None, cookie: str | None = None, timeout: int = 4 * 3600) -> tuple[int, dict, str]:
    headers = {'Content-Type': 'application/json'} if body else {}
    if cookie:
        headers['Cookie'] = cookie
    data = json.dumps(body).encode('utf-8') if body else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            text = resp.read().decode('utf-8')
            set_cookie = resp.headers.get('Set-Cookie', '')
            return resp.status, json.loads(text) if text else {}, set_cookie
    except urllib.error.HTTPError as e:
        text = e.read().decode('utf-8') if e else ''
        try:
            return e.code, (json.loads(text) if text else {}), ''
        except Exception:
            return e.code, {'raw': text}, ''


def login(email: str, password: str) -> str:
    code, body, set_cookie = http('POST', f'{API}/users/login', {'email': email, 'password': password})
    if code != 200:
        sys.exit(f'login failed: {code} {body}')
    cookie_part = set_cookie.split(';', 1)[0] if set_cookie else ''
    if not cookie_part:
        sys.exit('login OK but no Set-Cookie returned')
    return cookie_part


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--product', default='6743334779111805', help='Pixel Dungeon (default)')
    ap.add_argument('--panel', default='revenue', choices=['revenue', 'engagement', 'addon_content', 'overview', 'funnel'])
    ap.add_argument('--start', default='2026-03-01')
    ap.add_argument('--end', default='2026-03-31')
    ap.add_argument('--force', action='store_true', help='Pass forceRecollect to ignore existing rows')
    args = ap.parse_args()

    email, password = load_creds()
    print(f'[canary] logging in as {email} ...', flush=True)
    cookie = login(email, password)
    print('[canary] logged in', flush=True)

    body: dict = {
        'productIds': [args.product],
        'panels': [args.panel],
        'productDateRanges': [{
            'productId': args.product,
            'dateRanges': [{'startDate': args.start, 'endDate': args.end}],
        }],
    }
    if args.force:
        body['forceRecollect'] = True
    if args.panel == 'funnel':
        # event-attribution only per operator instruction (monthly last-touch deferred)
        body['funnelAttributions'] = ['event surface']

    print(f'[canary] POST /api/scrape/run body={json.dumps(body)}', flush=True)
    print('[canary] watch the browser; if backend pauses, see data/.debug-pause for context', flush=True)
    start = time.time()
    code, resp, _ = http('POST', f'{API}/scrape/run', body, cookie=cookie)
    dur = round(time.time() - start, 1)
    print(f'[canary] DONE in {dur}s — http={code}', flush=True)
    print(json.dumps(resp, indent=2, ensure_ascii=False), flush=True)
    return 0 if code == 200 and resp.get('ok') else 1


if __name__ == '__main__':
    sys.exit(main())
