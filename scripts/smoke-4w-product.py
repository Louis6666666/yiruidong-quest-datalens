#!/usr/bin/env python3
import json
import time
import urllib.request
import urllib.error

url = 'http://127.0.0.1:4001/api/scrape/run'
body = {
    'productIds': ['6743334779111805'],
    'productDateRanges': [
        {
            'productId': '6743334779111805',
            'dateRanges': [
                {'startDate': '2024-12-02', 'endDate': '2024-12-08', 'label': '2024-W49'},
                {'startDate': '2024-12-09', 'endDate': '2024-12-15', 'label': '2024-W50'},
                {'startDate': '2024-12-16', 'endDate': '2024-12-22', 'label': '2024-W51'},
                {'startDate': '2024-12-23', 'endDate': '2024-12-29', 'label': '2024-W52'},
            ],
        }
    ],
}
started = time.time()
print(json.dumps({'event': 'smoke_4w_start', 'started_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'body': body}, ensure_ascii=False), flush=True)
req = urllib.request.Request(
    url,
    data=json.dumps(body).encode('utf-8'),
    headers={'Content-Type': 'application/json'},
    method='POST',
)
try:
    with urllib.request.urlopen(req, timeout=12 * 60 * 60) as resp:
        text = resp.read().decode('utf-8', errors='replace')
        elapsed = time.time() - started
        print(json.dumps({'event': 'smoke_4w_done', 'status': resp.status, 'elapsed_sec': round(elapsed, 3), 'response': text}, ensure_ascii=False), flush=True)
except urllib.error.HTTPError as e:
    text = e.read().decode('utf-8', errors='replace')
    elapsed = time.time() - started
    print(json.dumps({'event': 'smoke_4w_http_error', 'status': e.code, 'elapsed_sec': round(elapsed, 3), 'response': text}, ensure_ascii=False), flush=True)
    raise
except Exception as e:
    elapsed = time.time() - started
    print(json.dumps({'event': 'smoke_4w_error', 'elapsed_sec': round(elapsed, 3), 'error': repr(e)}, ensure_ascii=False), flush=True)
    raise
