import fs from 'node:fs';
import path from 'node:path';

function readSnapshotFile() {
  const functionDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const candidates = [
    path.join(functionDir, 'snapshot.json'),
    path.join(functionDir, 'netlify/functions/snapshot.json'),
    path.join(process.cwd(), 'deploy-readonly/netlify/functions/snapshot.json'),
    path.join(process.cwd(), 'snapshot.json'),
    '/var/task/netlify/functions/snapshot.json',
    '/var/task/deploy-readonly/netlify/functions/snapshot.json',
    '/var/task/snapshot.json',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return JSON.parse(fs.readFileSync(candidate, 'utf8'));
  }
  return null;
}

let snapshot = null;

async function ensureSnapshot(event) {
  if (snapshot) return snapshot;
  snapshot = readSnapshotFile();
  if (snapshot) return snapshot;

  const host = event.headers?.host || event.headers?.Host;
  const proto = event.headers?.['x-forwarded-proto'] || 'https';
  if (!host) throw new Error('snapshot.json not found and request host unavailable');
  const url = `${proto}://${host}/snapshot.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`snapshot.json fetch failed: ${res.status} ${url}`);
  snapshot = await res.json();
  return snapshot;
}

const panelTables = {
  overview: 'panel_overview',
  funnel: 'panel_funnel',
  revenue: 'panel_revenue',
  'addon-content': 'panel_addon_content',
  addon_content: 'panel_addon_content',
  engagement: 'panel_engagement',
};

const panelResponseKeys = {
  overview: 'overview',
  funnel: 'funnel',
  revenue: 'revenue',
  'addon-content': 'addonContent',
  addon_content: 'addonContent',
  engagement: 'engagement',
};

function json(statusCode, body) {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS,PATCH,DELETE',
      'access-control-allow-headers': 'Content-Type',
    },
    body: JSON.stringify(body),
  };
}

function pathOf(event) {
  let p = event.path || '/';
  p = p.replace(/^\/\.netlify\/functions\/api/, '');
  p = p.replace(/^\/api/, '');
  return p || '/';
}

function q(event) {
  return event.queryStringParameters || {};
}

function byProduct(table, productId) {
  return (snapshot[table] || []).filter(r => r.product_id === productId);
}

function granularityRows(rows, granularity = 'weekly') {
  if (granularity === 'monthly') return rows.filter(r => (r.period_days ?? 7) >= 28 && (r.period_days ?? 7) <= 31);
  return rows.filter(r => (r.period_days ?? 7) === 7);
}

function rangeRows(rows, startDate, endDate) {
  return rows.filter(r => (!startDate || r.snapshot_date >= startDate) && (!endDate || r.snapshot_date <= endDate));
}

function newestFirst(rows) {
  return [...rows].sort((a, b) => String(b.snapshot_date).localeCompare(String(a.snapshot_date)));
}

function aggregateSnapshots(snapshots, options = {}) {
  if (!snapshots.length) return null;
  const sorted = newestFirst(snapshots);
  const weeks = [...sorted].reverse();
  const latest = sorted[0];
  const merged = { ...latest };
  const tsKeys = Object.keys(latest).filter(k => {
    const v = latest[k];
    return Array.isArray(v) && v.length > 0 && v[0] && typeof v[0] === 'object' && 'date' in v[0];
  });
  for (const key of tsKeys) {
    const byKey = new Map();
    for (const week of weeks) {
      const arr = week[key];
      if (!Array.isArray(arr)) continue;
      for (const row of arr) {
        if (!row.date) continue;
        const dateKey = String(row.date).slice(0, 10);
        if (options.startDate && dateKey < options.startDate) continue;
        if (options.endDate && dateKey > options.endDate) continue;
        const extra = row.type || row.grant_reason || row['Entitlement type'] || '';
        const component = row.component ? '|c=' + row.component : '';
        byKey.set(row.date + '||' + extra + component, row);
      }
    }
    merged[key] = [...byKey.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }
  for (const [field, keyField] of Object.entries({ addon_items: 'item', ts_refunds_by_reason: 'reason' })) {
    const collected = new Map();
    for (const week of weeks) {
      const arr = week[field];
      if (!Array.isArray(arr)) continue;
      for (const row of arr) {
        const k = row?.[keyField];
        if (k == null || k === '') continue;
        const existing = collected.get(String(k));
        if (!existing) collected.set(String(k), { ...row });
        else {
          for (const f of Object.keys(row)) {
            if (f !== keyField && typeof row[f] === 'number') existing[f] = (existing[f] || 0) + row[f];
          }
        }
      }
    }
    if (collected.size) merged[field] = [...collected.values()].sort((a, b) => (b.revenue || 0) - (a.revenue || 0));
  }
  merged._weekCount = weeks.length;
  merged._startDate = weeks[0]?.snapshot_date;
  merged._endDate = latest.snapshot_date;
  return merged;
}

function panelRows(productId, panel, params) {
  const table = panelTables[panel];
  if (!table) return [];
  let rows = byProduct(table, productId);
  const granularity = params.granularity === 'monthly' ? 'monthly' : 'weekly';
  rows = granularityRows(rows, granularity);
  if (panel === 'funnel') {
    const attr = params.attribution || params.funnelAttribution || 'event surface';
    rows = rows.filter(r => r.attribution === attr);
  }
  return newestFirst(rows);
}

function panelEndpoint(productId, panel, params) {
  const rows = panelRows(productId, panel, params);
  const granularity = params.granularity === 'monthly' ? 'monthly' : 'weekly';
  if (params.startDate && params.endDate) {
    const ranged = rangeRows(rows, params.startDate, params.endDate);
    if (granularity === 'monthly') return ranged;
    const agg = aggregateSnapshots(ranged, { startDate: params.startDate, endDate: params.endDate });
    return agg ? [agg] : [];
  }
  const limit = Math.min(Math.max(parseInt(params.limit || '1', 10) || 1, 1), 365);
  return rows.slice(0, limit);
}

function distinctDates(productId, periodKind, panel) {
  const tables = panel && panelTables[panel] ? [panelTables[panel]] : Object.values(panelTables);
  const dates = new Set();
  for (const table of tables) {
    for (const row of byProduct(table, productId)) {
      const days = row.period_days ?? 7;
      if (periodKind === 'weeks' && days === 7) dates.add(row.snapshot_date);
      if (periodKind === 'months' && days >= 28 && days <= 31) dates.add(row.snapshot_date);
    }
  }
  return [...dates].sort((a, b) => b.localeCompare(a));
}

function youtubeVideos(productId) {
  const products = new Map((snapshot.products || []).map(p => [p.id, p.name]));
  const metrics = snapshot.youtube_video_metrics || [];
  return (snapshot.youtube_videos || [])
    .filter(v => !productId || v.product_id === productId)
    .map(v => {
      const latest = metrics
        .filter(m => m.video_id_ref === v.id)
        .sort((a, b) => String(b.metric_date).localeCompare(String(a.metric_date)) || Number(b.id || 0) - Number(a.id || 0))[0];
      return {
        ...v,
        product_name: products.get(v.product_id) || null,
        metrics_count: metrics.filter(m => m.video_id_ref === v.id).length,
        metric_date: latest?.metric_date ?? null,
        views: latest?.views ?? null,
        impressions: latest?.impressions ?? null,
        ctr: latest?.ctr ?? null,
        avg_view_duration_sec: latest?.avg_view_duration_sec ?? null,
        retention_rate: latest?.retention_rate ?? null,
        likes: latest?.likes ?? null,
        comments: latest?.comments ?? null,
        shares: latest?.shares ?? null,
      };
    })
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)) || Number(b.id || 0) - Number(a.id || 0));
}

export async function handler(event) {
  await ensureSnapshot(event);
  if (event.httpMethod === 'OPTIONS') return json(200, { ok: true });
  const p = pathOf(event);
  const params = q(event);
  const method = event.httpMethod || 'GET';

  if (method !== 'GET') {
    if (p === '/users/login') return json(200, { ok: true, data: { email: 'readonly@questdatalens.local', role: 'viewer', display_name: 'Readonly Viewer' } });
    if (p === '/users/logout') return json(200, { ok: true });
    return json(403, { ok: false, error: 'Read-only Netlify snapshot. Mutations are disabled.' });
  }

  if (p === '/health') return json(200, { ok: true, service: 'quest-datalens-readonly', exported_at: snapshot.exported_at });
  if (p === '/users/me') return json(200, { ok: true, data: { email: 'readonly@questdatalens.local', role: 'admin', display_name: 'Readonly Viewer' } });
  if (p === '/users') return json(200, { ok: true, data: [], total: 0 });
  if (p === '/users/events') return json(200, { ok: true, data: [], total: 0 });
  if (p.startsWith('/scrape/')) return json(200, { ok: true, data: { enabled: false, readonly: true }, tasks: [] });

  if (p === '/products') return json(200, { ok: true, data: snapshot.products, total: snapshot.products.length });

  if (p === '/youtube/videos') {
    const data = youtubeVideos(params.productId);
    return json(200, { ok: true, data, total: data.length });
  }
  let ym = p.match(/^\/youtube\/videos\/(\d+)\/metrics$/);
  if (ym) {
    const videoId = Number(ym[1]);
    const data = (snapshot.youtube_video_metrics || [])
      .filter(m => m.video_id_ref === videoId)
      .sort((a, b) => String(a.metric_date).localeCompare(String(b.metric_date)) || Number(a.id || 0) - Number(b.id || 0));
    return json(200, { ok: true, data, total: data.length });
  }

  let m = p.match(/^\/products\/([^/]+)$/);
  if (m) {
    const product = snapshot.products.find(x => x.id === decodeURIComponent(m[1]));
    return product ? json(200, { ok: true, data: product }) : json(404, { ok: false, error: 'Product not found' });
  }
  m = p.match(/^\/products\/([^/]+)\/events$/);
  if (m) {
    const productId = decodeURIComponent(m[1]);
    const data = snapshot.product_events.filter(e => e.product_id === productId);
    return json(200, { ok: true, data, total: data.length });
  }

  m = p.match(/^\/shadow\/([^/]+)\/timeseries$/);
  if (m) {
    const productId = decodeURIComponent(m[1]);
    const data = snapshot.shadow_timeseries
      .filter(r => r.product_id === productId && r.panel === params.panel && r.period === params.period)
      .filter(r => params.attribution === undefined || r.attribution === params.attribution)
      .filter(r => (!params.startDate || r.date >= params.startDate) && (!params.endDate || r.date <= params.endDate))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map(r => ({ date: r.date, period: r.period, attribution: r.attribution, metrics: r.metrics }));
    return json(200, { ok: true, data, total: data.length });
  }
  m = p.match(/^\/shadow\/([^/]+)\/range$/);
  if (m) {
    const productId = decodeURIComponent(m[1]);
    const rows = snapshot.shadow_timeseries.filter(r => r.product_id === productId && r.panel === params.panel && r.period === params.period);
    const dates = rows.map(r => r.date).sort();
    return json(200, { ok: true, data: { min: dates[0] || null, max: dates[dates.length - 1] || null } });
  }

  m = p.match(/^\/panels\/([^/]+)\/(weeks|months)$/);
  if (m) {
    const productId = decodeURIComponent(m[1]);
    const kind = m[2];
    const dates = distinctDates(productId, kind, params.panel);
    return json(200, { ok: true, data: { [kind]: dates, earliest: dates[dates.length - 1] || null, latest: dates[0] || null, count: dates.length } });
  }
  m = p.match(/^\/panels\/([^/]+)\/all$/);
  if (m) {
    const productId = decodeURIComponent(m[1]);
    const data = {};
    for (const panel of ['overview', 'funnel', 'revenue', 'addon-content', 'engagement']) {
      data[panelResponseKeys[panel]] = panelEndpoint(productId, panel, params);
    }
    data._funnelAttribution = params.funnelAttribution || 'event surface';
    data._granularity = params.granularity === 'monthly' ? 'monthly' : 'weekly';
    return json(200, { ok: true, data });
  }
  m = p.match(/^\/panels\/([^/]+)\/history$/);
  if (m) {
    const productId = decodeURIComponent(m[1]);
    const panel = params.panel;
    const limit = Math.min(Math.max(parseInt(params.limit || '30', 10) || 30, 1), 365);
    return json(200, { ok: true, data: panelRows(productId, panel, params).slice(0, limit), total: limit });
  }
  m = p.match(/^\/panels\/([^/]+)\/([^/]+)$/);
  if (m) {
    const productId = decodeURIComponent(m[1]);
    const panel = decodeURIComponent(m[2]);
    if (panelTables[panel]) {
      const data = panelEndpoint(productId, panel, params);
      return json(200, { ok: true, data, total: data.length, _granularity: params.granularity === 'monthly' ? 'monthly' : 'weekly' });
    }
  }

  return json(404, { ok: false, error: `Readonly API route not found: ${p}` });
}
