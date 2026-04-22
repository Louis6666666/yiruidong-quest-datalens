import Database from 'better-sqlite3';
import path from 'path';

const DB_PATH = path.join(__dirname, '../data/datalens.sqlite');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Assumes migration 002_panel_redesign.sql has already been run.
// Tables: products, panel_overview, panel_funnel, panel_revenue,
//         panel_engagement, panel_addon_content

const today = '2026-04-09';
const period_days = 28;

// ========== Product ==========
db.prepare(`
  INSERT OR REPLACE INTO products (id, name, platform, status, build_version, category, organization)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(
  '23963943953294730', 'Lethal Animal', 'Meta Horizon Store', 'Released', '2.06.06', 'Games', 'SUPLIFE PTE'
);

// ========== Panel Overview ==========
db.prepare(`
  INSERT OR REPLACE INTO panel_overview (
    product_id, snapshot_date, period_days,
    lifetime_addon_revenue, lifetime_installs, lifetime_active_users,
    avg_time_spent_minutes, rating_avg
  ) VALUES (?,?,?,?,?,?,?,?)
`).run(
  '23963943953294730', today, period_days,
  88426, 157812, 134497,          // lifetime
  52.85, 4.7                      // usage & rating
);

// ========== Panel Funnel ==========
db.prepare(`
  INSERT OR REPLACE INTO panel_funnel (
    product_id, snapshot_date, period_days,
    reach, clicks, conversions, wishlist_adds,
    reach_to_click_rate, click_to_conversion_rate, reach_to_conversion_rate,
    active_wishlists, wishlist_purchases,
    surface_totals
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
`).run(
  '23963943953294730', today, period_days,
  1680024, 102976, 39434, 468,                    // top-level counts
  0.061, 0.383, 0.0235,                           // rates (decimal)
  6660, 512,                                      // wishlist
  JSON.stringify({Store:{reach:1373748,clicks:77893,conversions:37155,wishlist:426},Search:{reach:604339,clicks:24469,conversions:1376,wishlist:32},'Horizon feed':{reach:30383,clicks:1837,conversions:713,wishlist:7},Other:{reach:6146,clicks:454,conversions:85,wishlist:2}})
);

// ========== Panel Revenue ==========
db.prepare(`
  INSERT OR REPLACE INTO panel_revenue (
    product_id, snapshot_date, period_days,
    total_revenue, addon_revenue,
    total_entitlements, addon_items
  ) VALUES (?,?,?,?,?,?,?)
`).run(
  '23963943953294730', today, period_days,
  20460, 20637, 40007,
  JSON.stringify([
    {item:'Demodog Bundle', revenue:7947.11, entitlements:4231, first_time:2189},
    {item:'Jump Start Pack', revenue:5873.20, entitlements:3102, first_time:1745},
    {item:'Gold (5000)', sku:'5000g', revenue:2852.99, entitlements:1890, first_time:1024},
    {item:'Gold (2200)', sku:'2200g', revenue:2216.11, entitlements:1478, first_time:812},
    {item:'Gold (1000)', sku:'1000g', revenue:1747.60, entitlements:1156, first_time:634}
  ])
);

// ========== Panel Engagement ==========
db.prepare(`
  INSERT OR REPLACE INTO panel_engagement (
    product_id, snapshot_date, period_days,
    active_users, avg_time_per_user_minutes, avg_time_per_session_minutes,
    retention_data
  ) VALUES (?,?,?,?,?,?,?)
`).run(
  '23963943953294730', today, period_days,
  49113, 52.85, 17.14,
  JSON.stringify({
    cohort_type:'weekly',
    retention_d1:36.8, retention_d7:12.2, retention_d14:8.8, retention_d28:5.4,
    latest_cohorts:[12794,7629,3593,4404,5762,5779,6961,7151,4707,6414,7779,10469]
  })
);

// ========== Panel Add-on Content ==========
db.prepare(`
  INSERT OR REPLACE INTO panel_addon_content (
    product_id, snapshot_date, period_days,
    total_revenue, total_entitlements, entitlement_sources
  ) VALUES (?,?,?,?,?,?)
`).run(
  '23963943953294730', today, period_days,
  20637.01, 1192,
  JSON.stringify([
    {source:'In-app purchases', revenue:17107.39, entitlements:1021},
    {source:'Mobile app purchases', revenue:2896.27, entitlements:76},
    {source:'Store purchases', revenue:494.79, entitlements:21},
    {source:'Other', revenue:138.56, entitlements:74}
  ])
);

console.log('✅ Lethal Animal data seeded successfully!');

// Quick verification
const tables = ['products','panel_overview','panel_funnel','panel_revenue','panel_engagement','panel_addon_content'];
for (const t of tables) {
  const count = db.prepare(`SELECT COUNT(*) as c FROM ${t}`).get() as any;
  console.log(`  ${t}: ${count.c} rows`);
}

db.close();
