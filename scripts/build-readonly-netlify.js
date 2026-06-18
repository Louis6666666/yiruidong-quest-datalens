const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'deploy-readonly');
const publicDir = path.join(out, 'public');
const functionsDir = path.join(out, 'netlify', 'functions');
const db = new Database(path.join(root, 'data', 'datalens.sqlite'), { readonly: true });

const panelJsonFields = {
  panel_overview: ['countries', 'ts_active_users', 'ts_retention', 'kpis'],
  panel_funnel: ['surface_totals', 'surface_rates', 'ts_funnel', 'ts_conversion', 'ts_wishlist_90d', 'ts_wishlist'],
  panel_revenue: [
    'ts_total_revenue', 'ts_entitlement_grants', 'ts_addon_revenue', 'addon_items',
    'ts_refunds', 'kpis', 'ts_app_sales_revenue', 'ts_copies_sold',
    'ts_refunds_by_reason', 'ts_addon_entitlements',
  ],
  panel_engagement: ['ts_active_users', 'ts_growth', 'retention_cohorts', 'kpis'],
  panel_addon_content: ['ts_arppu', 'ts_top_items', 'ts_addon_revenue', 'kpis'],
};

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

function mkdirp(p) {
  fs.mkdirSync(p, { recursive: true });
}

function copyDir(src, dest) {
  mkdirp(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

function parseMaybeJson(v) {
  if (typeof v !== 'string' || !v.trim()) return v;
  const s = v.trim();
  if (!s.startsWith('{') && !s.startsWith('[')) return v;
  try { return JSON.parse(s); } catch { return v; }
}

function rows(table) {
  return db.prepare(`SELECT * FROM ${table}`).all().map(row => {
    const jsonFields = panelJsonFields[table] || [];
    for (const f of jsonFields) row[f] = parseMaybeJson(row[f]);
    return row;
  });
}

rmrf(out);
mkdirp(publicDir);
mkdirp(functionsDir);
copyDir(path.join(root, 'frontend'), publicDir);

fs.writeFileSync(path.join(publicDir, '_redirects'), [
  '/api/* /.netlify/functions/api/:splat 200',
  '/* /index.html 200',
  '',
].join('\n'));

const snapshot = {
  exported_at: new Date().toISOString(),
  products: rows('products'),
  product_events: rows('product_events'),
  panel_overview: rows('panel_overview'),
  panel_funnel: rows('panel_funnel'),
  panel_revenue: rows('panel_revenue'),
  panel_engagement: rows('panel_engagement'),
  panel_addon_content: rows('panel_addon_content'),
  shadow_timeseries: rows('shadow_timeseries').map(r => ({ ...r, metrics: parseMaybeJson(r.metrics) })),
  youtube_videos: rows('youtube_videos'),
  youtube_video_metrics: rows('youtube_video_metrics'),
};

const snapshotJson = JSON.stringify(snapshot);
fs.writeFileSync(path.join(functionsDir, 'snapshot.json'), snapshotJson);
fs.writeFileSync(path.join(publicDir, 'snapshot.json'), snapshotJson);
fs.copyFileSync(path.join(root, 'deploy-readonly-api.mjs'), path.join(functionsDir, 'api.mjs'));
fs.writeFileSync(path.join(out, 'netlify.toml'), [
  '[build]',
  '  publish = "public"',
  '  functions = "netlify/functions"',
  '',
  '[functions]',
  '  included_files = ["netlify/functions/snapshot.json"]',
  '',
].join('\n'));

const sizeMb = (fs.statSync(path.join(functionsDir, 'snapshot.json')).size / 1024 / 1024).toFixed(1);
console.log(`Built ${out}`);
console.log(`Snapshot size: ${sizeMb} MB`);
