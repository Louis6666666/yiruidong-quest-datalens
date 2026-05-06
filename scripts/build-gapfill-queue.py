#!/usr/bin/env python3
import sqlite3, json
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path('/Users/xutailang/Projects/quest-datalens')
DB = ROOT / 'data/datalens.sqlite'
conn = sqlite3.connect(DB)
conn.row_factory = sqlite3.Row
products = conn.execute("SELECT id,name,product_type FROM products ORDER BY name").fetchall()

panel_tables = {
    'overview': 'panel_overview',
    'funnel': 'panel_funnel',
    'revenue': 'panel_revenue',
    'addon_content': 'panel_addon_content',
    'engagement': 'panel_engagement',
}

def relevant(ptype):
    if ptype == 'free_referral':
        return ['overview','funnel','engagement']
    return ['overview','funnel','revenue','addon_content','engagement']

def sundays_between(start, end):
    d = datetime.strptime(start, '%Y-%m-%d').date()
    e = datetime.strptime(end, '%Y-%m-%d').date()
    while d <= e:
        yield d.isoformat()
        d += timedelta(days=7)

def monday_for(sunday):
    d = datetime.strptime(sunday, '%Y-%m-%d').date()
    return (d - timedelta(days=6)).isoformat()

def iso_label(sunday):
    d = datetime.strptime(sunday, '%Y-%m-%d').date()
    iso = d.isocalendar()
    return f'{iso.year}-W{iso.week:02d}'

entries_by_week = {}
summary = []
for p in products:
    pid, name, ptype = p['id'], p['name'], p['product_type']
    panels = relevant(ptype)
    ranges=[]
    for panel in panels:
        table=panel_tables[panel]
        row=conn.execute(f"SELECT MIN(snapshot_date) mn, MAX(snapshot_date) mx FROM {table} WHERE product_id=? AND period_days=7", (pid,)).fetchone()
        if row['mn'] and row['mx']:
            ranges.append((row['mn'], row['mx']))
    if not ranges:
        continue
    start=min(r[0] for r in ranges)
    end=max(r[1] for r in ranges)
    product_missing=[]
    for sunday in sundays_between(start,end):
        missing=[]
        for panel in panels:
            table=panel_tables[panel]
            if panel == 'funnel':
                attrs = {r[0] for r in conn.execute("SELECT attribution FROM panel_funnel WHERE product_id=? AND snapshot_date=? AND period_days=7", (pid,sunday)).fetchall()}
                if 'last-touch surface' not in attrs: missing.append('funnel:last-touch')
                if 'event surface' not in attrs: missing.append('funnel:event')
            else:
                c=conn.execute(f"SELECT COUNT(*) FROM {table} WHERE product_id=? AND snapshot_date=? AND period_days=7", (pid,sunday)).fetchone()[0]
                if c == 0: missing.append(panel)
        if missing:
            product_missing.append((sunday, missing))
            key=sunday
            entries_by_week.setdefault(key, {'productIds':[], 'missing':{}})
            entries_by_week[key]['productIds'].append(pid)
            entries_by_week[key]['missing'][pid]=missing
    summary.append({'id':pid,'name':name,'product_type':ptype,'range':[start,end],'missing_weeks':len(product_missing),'missing_detail':product_missing[:10]})

entries=[]
name_map={p['id']: p['name'].replace(' ','') for p in products}
for sunday in sorted(entries_by_week):
    item=entries_by_week[sunday]
    pids=item['productIds']
    names='+'.join(name_map[pid] for pid in pids)
    entries.append({
        'productIds': pids,
        'startDate': monday_for(sunday),
        'endDate': sunday,
        'label': f'gap-fill {iso_label(sunday)} {names}'
    })
print(json.dumps({'summary':summary,'queue_len':len(entries),'entries':entries}, ensure_ascii=False, indent=2))
