#!/usr/bin/env python3
import json, time, urllib.request, urllib.error
url='http://127.0.0.1:4001/api/scrape/run'
body={
  'productIds':['6743334779111805'],
  'panels':['overview'],
  'productDateRanges':[{'productId':'6743334779111805','dateRanges':[
    {'startDate':'2024-12-02','endDate':'2024-12-08','label':'2024-W49'},
    {'startDate':'2024-12-09','endDate':'2024-12-15','label':'2024-W50'},
  ]}]
}
started=time.time()
print(json.dumps({'event':'smoke_datepicker_overview_2w_start','started_at':time.strftime('%Y-%m-%dT%H:%M:%S%z'),'body':body},ensure_ascii=False),flush=True)
req=urllib.request.Request(url,data=json.dumps(body).encode(),headers={'Content-Type':'application/json'},method='POST')
try:
  with urllib.request.urlopen(req,timeout=3600) as resp:
    text=resp.read().decode('utf-8','replace')
    print(json.dumps({'event':'smoke_datepicker_overview_2w_done','status':resp.status,'elapsed_sec':round(time.time()-started,3),'response':text},ensure_ascii=False),flush=True)
except urllib.error.HTTPError as e:
  text=e.read().decode('utf-8','replace')
  print(json.dumps({'event':'smoke_datepicker_overview_2w_http_error','status':e.code,'elapsed_sec':round(time.time()-started,3),'response':text},ensure_ascii=False),flush=True)
  raise
