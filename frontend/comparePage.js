/**
 * comparePage.js — Comparison Analysis page (二级 mode under "对比分析").
 *
 * Two sections in one page:
 *   A. Cross-product, same-dimension — pick N products + 1 metric, see lines side-by-side.
 *   B. Pair-coupling, cross-dimension — for each predefined pair (PD-DF, HS-HF) show two
 *      small-multiple charts (free side metric on top, paid side metric below) so the
 *      causal coupling (DF.reach → PD.purchases, PD.revenue → DF.users) is readable
 *      without scale conflicts. Lag shift slider lets the operator eyeball lead/lag.
 *
 * Data philosophy (per backfill-postmortem follow-up): NO frontend aggregation.
 *   - Day granularity → read ts_* JSON daily arrays directly.
 *   - Week granularity → read kpis JSON per snapshot (Meta's deduped weekly value);
 *     fall back to scalar columns ONLY for additive metrics (revenue, funnel reach
 *     from surface_totals "All").
 *   - Month granularity → grayed out in v1; backend needs to scrape with month
 *     date range to get correctly deduped MAU/retained/etc — see project memory.
 *   - The only allowed front-end calculation is paying-users-IAP-estimate
 *     (addon_revenue / arppu), since user explicitly defined it as a derived metric.
 *
 * Rendering strategy:
 *   - Activate is idempotent — re-entering the page re-renders without re-fetching
 *     unless products changed.
 *   - Charts use the same ECharts instance pool the single-product page uses
 *     (echarts.getInstanceByDom + dispose-on-resize via main page's listener).
 *   - All API calls go to /api/panels/:productId/history, which returns RAW
 *     per-week snapshots (no aggregator), so no broken sum-of-daily compounding.
 */

(function () {
  'use strict';

  // ── Configuration ───────────────────────────────────────────────────────────

  /** Hard-coded paid + free_referral pairs (per memory: PD-DF, HS-HF). LA/AB are standalone. */
  const PRODUCT_PAIRS = [
    { id: 'pd-df', label: 'Pixel Dungeon ⇄ Dungeon Free',
      paidId: '6743334779111805', freeId: '7766928490091147' },
    { id: 'hs-hf', label: 'Horror Simulator ⇄ Horror Free',
      paidId: '6847023095354894', freeId: '7804019456313851' },
    { id: 'bf-ff', label: 'BOXING FITNESS ⇄ Fitness Free',
      paidId: '5570284493072465', freeId: '6726707740760941' },
    { id: 'hn-sf', label: 'Horror Nights ⇄ Scary Free',
      paidId: '8921525787889402', freeId: '6904307006303740' },
    { id: 're-ef', label: 'Room Escape ⇄ Escape Free',
      paidId: '8790343097672718', freeId: '24467240542922395' },
  ];

  /** Stable per-product color so a product looks the same on every chart. */
  const PRODUCT_COLORS = {
    '23963943953294730': '#ef4444', // Lethal Animal — red
    '6743334779111805': '#3b82f6',  // Pixel Dungeon — blue
    '7766928490091147': '#06b6d4',  // Dungeon Free — cyan
    '9937659779651191': '#fb923c',  // Animal Battlegrounds — orange
    '7804019456313851': '#a855f7',  // Horror Free — purple
    '6847023095354894': '#ec4899',  // Horror Simulator — pink
    '8790343097672718': '#14b8a6',  // Room Escape — teal
    '8921525787889402': '#f59e0b',  // Horror Nights — amber
    '5570284493072465': '#22c55e',  // BOXING FITNESS — green
    '24467240542922395': '#84cc16', // Escape Free — lime
    '6726707740760941': '#6366f1',  // Fitness Free — indigo
    '6904307006303740': '#e11d48',  // Scary Free — rose
  };

  const API = '/api';

  /**
   * Metric registry.
   *
   * `shadow` describes how to read from the shadow_timeseries layer:
   *   panel  — which shadow panel to query
   *   key    — which metrics JSON key to extract
   *   attr   — funnel attribution (default: 'event surface')
   *
   * The legacy `day/week/month` extractor functions are kept for Section B
   * (pair-coupling charts) which still reads from panel_* history.
   */
  const METRICS = [
    // ── 第一条线：曝光 → 转化漏斗 ──
    { key: 'reach', label: '曝光 (reach)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      shadow: { panel: 'funnel', key: 'reach', attr: 'event surface' },
      day:   s => mapDaily(s.ts_funnel, 'reach'),
      week:  s => s.reach,
    },
    { key: 'clicks', label: '点击 (clicks)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      shadow: { panel: 'funnel', key: 'clicks', attr: 'event surface' },
      day:   s => mapDaily(s.ts_funnel, 'clicks'),
      week:  s => s.clicks,
    },
    { key: 'conversions', label: '转化 (conversions)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      shadow: { panel: 'funnel', key: 'conversions', attr: 'event surface' },
      day:   s => mapDaily(s.ts_funnel, 'conversions'),
      week:  s => s.conversions,
    },
    { key: 'new_users', label: '新增用户 (new_users)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      shadow: { panel: 'engagement', key: 'new_users' },
      day:   s => mapDaily(s.ts_growth, 'new_users'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_new_users'),
    },
    { key: 'paying_users_iap', label: '付费用户数 · 内购 (IAP 推算)', group: 'funnel',
      applies: ['paid', 'free_iap'],
      panel: 'revenue+addon',
      shadow: { panel: 'revenue+addon', revenueKey: 'addon_revenue', addonKey: 'arppu' },
      day:   s => computePayingUsersDaily(s),
      week:  s => computePayingUsersWeek(s),
    },
    { key: 'paying_users_copies', label: '付费用户数 · 本体购买 (copies)', group: 'funnel',
      applies: ['paid'],
      panel: 'revenue',
      shadow: { panel: 'revenue', key: 'copies_sold' },
      day:   s => mapCopiesSold(s),
      week:  s => kpiNumeric(s.kpis, 'revenue_copies_sold'),
    },

    // ── 第二条线：活跃 → 留存 → 变现 ──
    { key: 'active_users', label: '活跃用户 (DAU/WAU)', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      shadow: { panel: 'engagement', key: 'active_users' },
      day:   s => mapDaily(s.ts_active_users, 'value'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_active_users'),
      labelByGranularity: g => g === 'day' ? '日活 DAU' : g === 'week' ? '周活 WAU' : '月活 MAU',
    },
    { key: 'retained_7d', label: '7 日留存', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      shadow: { panel: 'engagement', key: 'retained_7d' },
      day:   s => mapDaily(s.ts_growth, 'retained_7d'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_retained_previous_7_days'),
    },
    { key: 'retained_30d', label: '30 日留存', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      shadow: { panel: 'engagement', key: 'retained_30d' },
      day:   s => mapDaily(s.ts_growth, 'retained_30d'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_retained_previous_30_days'),
    },
    { key: 'resurrected_7d', label: '7 日回流', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      shadow: { panel: 'engagement', key: 'resurrected_7d' },
      day:   s => mapDaily(s.ts_growth, 'resurrected_7d'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_resurrected_previous_7_days'),
    },
    { key: 'resurrected_30d', label: '30 日回流', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      shadow: { panel: 'engagement', key: 'resurrected_30d' },
      day:   s => mapDaily(s.ts_growth, 'resurrected_30d'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_resurrected_previous_30_days'),
    },
    { key: 'total_revenue', label: '总收入 (USD, 净)', group: 'lifecycle', applies: ['paid', 'free_iap'],
      panel: 'revenue',
      // NET via derive: subtracts refunds from gross. Both fields are fully
      // populated across all products in shadow; the net_revenue scalar is
      // not (added 2026-05-25, no backfill yet). Reverting to derive is the
      // unified way to give NET semantics without depending on field coverage.
      shadow: { panel: 'revenue',
        derive: m => (m.total_revenue == null) ? null : Number(m.total_revenue) - Number(m.total_refunds || 0) },
      // NET revenue convention (operator 2026-05-25): daily and weekly values
      // both subtract refunds from gross. Day uses the 4-row/day aggregator;
      // week derives from scalar columns to avoid recomputing from ts.
      // Definition: NET = app_sales + addon_purchases - app_refunds - addon_refunds.
      day:   s => mapDailyTotalRevenueNet(s.ts_total_revenue),
      week:  s => {
        if (s.total_revenue == null) return null;
        return Number(s.total_revenue) - Number(s.total_refunds || 0);
      },
      isMoney: true,
    },
    { key: 'arppu', label: 'ARPPU', group: 'lifecycle', applies: ['paid', 'free_iap'],
      panel: 'addon_content',
      shadow: { panel: 'addon_content', key: 'arppu' },
      day:   s => mapDaily(s.ts_arppu, 'value'),
      week:  s => kpiNumeric(s.kpis, 'addon_kpi_arppu'),
      isMoney: true,
    },
  ];

  const METRIC_BY_KEY = Object.fromEntries(METRICS.map(m => [m.key, m]));

  // ── Pure helpers ────────────────────────────────────────────────────────────

  /**
   * Display formatter for a metric value. Rounds away JS float pollution
   * (e.g. 5678.9499999999 -> $5,678.95) and applies K/M suffixes for
   * readability. ARPPU keeps cents; other money rounds when >= $100.
   */
  /**
   * Build a 2-axis x-axis spec for compare charts. Same approach as
   * single-product page (buildDateXAxes in index.html): when the date
   * range spans multiple years, a second horizontal bold YYYY axis sits
   * below the rotated MM-DD axis. Numeric week-index axes (timeAlign=
   * 'launch') stay single-axis since there's no year info to surface.
   *
   * Returns { xAxis, extraGridBottom } — caller folds extraGridBottom
   * into grid.bottom.
   */
  function buildCompareXAxes(xs, opts) {
    const o = opts || {};
    const fontSize = o.fontSize ?? 10;
    const baseAxis = {
      type: 'category',
      data: xs,
      name: o.name,
      nameLocation: o.name ? 'middle' : undefined,
      nameGap: o.nameGap ?? 28,
      nameTextStyle: o.nameTextStyle,
      axisLine: { lineStyle: { color: '#2a2d3e' } },
    };
    if (!Array.isArray(xs) || !xs.length) {
      return { xAxis: { ...baseAxis, axisLabel: { color: '#64748b', fontSize } }, extraGridBottom: 0 };
    }
    if (typeof xs[0] === 'number') {
      return {
        xAxis: { ...baseAxis, axisLabel: { color: '#64748b', fontSize, formatter: v => `W${v}` } },
        extraGridBottom: 0,
      };
    }
    const years = new Set();
    for (const x of xs) if (typeof x === 'string' && x.length >= 4) years.add(x.slice(0, 4));
    const multiYear = years.size > 1;
    const mdOnly = v => (typeof v === 'string' && v.length >= 10 ? v.slice(5) : v);
    if (!multiYear) {
      return {
        xAxis: { ...baseAxis, axisLabel: { color: '#64748b', fontSize, formatter: mdOnly } },
        extraGridBottom: 0,
      };
    }
    const yearByIndex = new Array(xs.length).fill('');
    let prev = null;
    for (let i = 0; i < xs.length; i++) {
      const x = xs[i];
      if (typeof x !== 'string' || x.length < 4) continue;
      const yr = x.slice(0, 4);
      if (yr !== prev) { yearByIndex[i] = yr; prev = yr; }
    }
    const yearFmt = (_v, idx) => yearByIndex[idx] || '';
    return {
      xAxis: [
        { ...baseAxis, axisLabel: { color: '#64748b', fontSize, formatter: mdOnly, rotate: 30 } },
        {
          type: 'category',
          data: xs,
          position: 'bottom',
          offset: 26,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: {
            interval: 0, rotate: 0, margin: 6,
            color: '#e2e8f0', fontSize: fontSize + 2, fontWeight: 'bold',
            formatter: yearFmt,
          },
        },
      ],
      extraGridBottom: 22,
    };
  }

  function fmtMetricValue(metric, v) {
    if (v == null || Number.isNaN(Number(v))) return '—';
    const n = Number(v);
    const abs = Math.abs(n);
    if (metric.isMoney) {
      if (abs >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
      if (abs >= 1e3) return '$' + (n / 1e3).toFixed(2) + 'K';
      // ARPPU and similar small dollar amounts: keep cents.
      // Larger whole-dollar revenue: round to integer dollars + thousands separator.
      const decimals = metric.key === 'arppu' || abs < 100 ? 2 : 0;
      return '$' + n.toFixed(decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }
    if (abs >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (abs >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    // Counts (active users, conversions) are integers in nature.
    return Math.round(n).toLocaleString();
  }

  function safeJsonField(v) {
    if (Array.isArray(v) || (v && typeof v === 'object')) return v;
    if (typeof v === 'string' && v.trim()) {
      try { return JSON.parse(v); } catch { return null; }
    }
    return null;
  }

  /** Extract a daily series from a JSON-or-array field. Returns [{date, value}, ...]. */
  function mapDaily(field, key) {
    const arr = safeJsonField(field);
    if (!Array.isArray(arr)) return [];
    return arr
      .map(row => ({ date: row && row.date, value: row ? row[key] : null }))
      .filter(r => r.date != null && r.value != null && !Number.isNaN(Number(r.value)))
      .map(r => ({ date: String(r.date).slice(0, 10), value: Number(r.value) }));
  }

  /**
   * Daily NET total revenue from ts_total_revenue's long-format rows.
   * Source rows: [{date, type, component, revenue}, ...] (4 rows/day:
   * purchases-app, purchases-addon, refunds-app, refunds-addon).
   * Net = app_sales + addon - app_refunds - addon_refunds.
   * Mirrors the single-product page's net-revenue semantics (index.html:2114).
   */
  function mapDailyTotalRevenueNet(field) {
    const arr = safeJsonField(field);
    if (!Array.isArray(arr)) return [];
    const byDate = new Map();
    for (const row of arr) {
      if (!row || !row.date) continue;
      const date = String(row.date).slice(0, 10);
      if (!byDate.has(date)) byDate.set(date, 0);
      const v = Math.abs(Number(row.revenue) || 0);
      const isRefund = row.type === 'refunds';
      byDate.set(date, byDate.get(date) + (isRefund ? -v : v));
    }
    return [...byDate.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, value]) => ({ date, value }));
  }

  /** Extract a numeric KPI value from the kpis JSON array by label. */
  function kpiNumeric(kpis, label) {
    const arr = safeJsonField(kpis);
    if (!Array.isArray(arr)) return null;
    const hit = arr.find(k => k && k.label === label);
    if (!hit) return null;
    return typeof hit.numeric === 'number' ? hit.numeric : null;
  }

  /** Daily IAP paying-user estimate per day = addon_revenue[d] / arppu[d]. */
  function computePayingUsersDaily(joinedSnapshot) {
    // ts_addon_revenue rows: {date, revenue, entitlements} — value key is 'revenue', not 'value'.
    const rev = mapDaily(joinedSnapshot.ts_addon_revenue, 'revenue');
    const arppu = mapDaily(joinedSnapshot.ts_arppu, 'value');
    const arppuByDate = new Map(arppu.map(r => [r.date, r.value]));
    return rev.map(r => {
      const ar = arppuByDate.get(r.date);
      if (!ar || ar <= 0) return { date: r.date, value: 0 };
      return { date: r.date, value: r.value / ar };
    });
  }

  /** Weekly IAP paying-user estimate = weekly addon_revenue / weekly arppu KPI. */
  function computePayingUsersWeek(joinedSnapshot) {
    const rev = joinedSnapshot.addon_revenue;  // panel_revenue scalar, additive, matches KPI
    const arppu = kpiNumeric(joinedSnapshot.kpis_addon, 'addon_kpi_arppu');
    if (rev == null || !arppu || arppu <= 0) return null;
    return rev / arppu;
  }

  /** Daily copies-sold for paid products. Source: ts_copies_sold {date, value} array. */
  function mapCopiesSold(s) {
    return mapDaily(s.ts_copies_sold, 'value');
  }

  /** Short product-type label, matched to the single-product page convention. */
  function productTypeShort(pt) {
    if (pt === 'paid') return 'paid';
    if (pt === 'free_referral') return 'free';
    if (pt === 'free_iap') return 'iap';
    return pt || '?';
  }

  /** Add or subtract whole days from an ISO date string, returning ISO date string. */
  function addDaysIso(dateStr, days) {
    const d = new Date(dateStr + 'T12:00:00');
    d.setDate(d.getDate() + days);
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${y}-${mo}-${da}`;
  }

  /** Filter snapshots whose snapshot_date falls within [startSunday, endSunday] inclusive. */
  function filterSnapshotsByRange(snapshots, startSunday, endSunday) {
    if (!startSunday && !endSunday) return snapshots;
    return snapshots.filter(s => {
      const sd = String(s.snapshot_date);
      if (startSunday && sd < startSunday) return false;
      if (endSunday && sd > endSunday) return false;
      return true;
    });
  }

  /**
   * Build the union of WEEKLY snapshot_dates across multiple products. Returns
   * ascending-sorted unique 'YYYY-MM-DD' Sundays. Monthly snapshots are
   * intentionally excluded — they have month-end dates (e.g., 2026-04-30
   * which is a Thursday) that would render nonsense week-range labels in
   * the From/To dropdowns. The range filter still catches monthly rows
   * later because it compares snapshot_date as a string.
   */
  function unionWeeks(snapshotsByProduct) {
    const set = new Set();
    for (const arr of Object.values(snapshotsByProduct)) {
      for (const s of arr || []) {
        if (s && s.snapshot_date && s.period_days === 7) set.add(String(s.snapshot_date));
      }
    }
    return [...set].sort();
  }

  // ── State ───────────────────────────────────────────────────────────────────

  // Always fetch enough history that any preset (4W..All) can be served from
  // cache without re-fetching. We pull both weekly snapshots (period_days=7)
  // and monthly snapshots (period_days in 28..31) from the same panel_*
  // tables; 200 rows comfortably covers 78 weekly + 18 monthly per product
  // with headroom for future growth.
  const FETCH_LIMIT_WEEKS = 200;

  /** Predicate: a row is a weekly snapshot. */
  const isWeekly  = s => s && s.period_days === 7;
  /** Predicate: a row is a monthly snapshot (28/29/30/31-day window). */
  const isMonthly = s => s && s.period_days >= 28 && s.period_days <= 31;

  const state = {
    products: [],
    initialized: false,
    /** Active compare tab: 'single' | 'multi' | 'pair'. Default = single. */
    activeTab: 'single',
    /** Union of all available snapshot Sundays across selected products (Section A). */
    availableWeeksA: [],
    availableWeeksB: [],
    availableWeeks0: [],
    section0: {
      productId: null,                              // single product
      selectedMetricKeys: ['reach', 'conversions', 'active_users', 'total_revenue'],  // default set
      granularity: 'week',
      rangeStart: null,
      rangeEnd: null,
    },
    sectionA: {
      selectedProductIds: new Set(),
      metricKey: 'conversions',
      granularity: 'week',  // 'day' | 'week' | 'month' (month grayed in v1)
      timeAlign: 'calendar',  // 'calendar' | 'launch'
      rangeStart: null,  // ISO Sunday string
      rangeEnd: null,    // ISO Sunday string
    },
    sectionB: {
      pairId: 'all',
      freeMetricKey: 'reach',
      paidMetricKey: 'total_revenue',
      granularity: 'week',
      chartMode: 'stacked',
      lagWeeks: 0,
      rangeStart: null,
      rangeEnd: null,
    },
  };

  /** Pick a default range from a sorted weeks list — last 26 weeks if available. */
  function defaultRangeFromWeeks(weeks, fallbackCount = 26) {
    if (!weeks.length) return { start: null, end: null };
    const end = weeks[weeks.length - 1];
    const start = weeks[Math.max(0, weeks.length - fallbackCount)];
    return { start, end };
  }

  /** Apply a "last N weeks" preset against the available weeks list. */
  function applyWeeksPreset(weeks, preset) {
    if (!weeks.length) return { start: null, end: null };
    if (preset === 'all') return { start: weeks[0], end: weeks[weeks.length - 1] };
    const n = Number(preset);
    if (!Number.isFinite(n) || n <= 0) return { start: weeks[0], end: weeks[weeks.length - 1] };
    const end = weeks[weeks.length - 1];
    const start = weeks[Math.max(0, weeks.length - n)];
    return { start, end };
  }

  // ── Shadow layer helpers ──────────────────────────────────────────────────
  // shadowCache: "productId|panel|period|attr" → ShadowRow[]
  // Fetches the full available history once and caches; date filtering is done
  // in-memory so switching the time range never triggers a new request.
  const shadowCache = new Map();
  const SHADOW_WIDE_START = '2020-01-01';
  const SHADOW_WIDE_END   = '2035-12-31';

  async function fetchShadowAll(productId, panel, period, attr) {
    const key = `${productId}|${panel}|${period}|${attr ?? ''}`;
    if (shadowCache.has(key)) return shadowCache.get(key);
    const params = new URLSearchParams({ panel, period, startDate: SHADOW_WIDE_START, endDate: SHADOW_WIDE_END });
    if (attr) params.set('attribution', attr);
    const url = `${API}/shadow/${encodeURIComponent(productId)}/timeseries?${params}`;
    const res = await fetch(url).then(r => r.json());
    const data = (res.ok && Array.isArray(res.data)) ? res.data : [];
    shadowCache.set(key, data);
    return data;
  }

  /** Build a {x, y, date} series from shadow rows, filtered to [startDate, endDate]. */
  function buildSeriesFromShadow(rows, metricKey, startDate, endDate) {
    return rows
      .filter(r => {
        if (startDate && r.date < startDate) return false;
        if (endDate   && r.date > endDate)   return false;
        const v = r.metrics[metricKey];
        return v != null && !Number.isNaN(Number(v));
      })
      .map(r => ({ x: r.date, y: Number(r.metrics[metricKey]), date: r.date }));
  }

  /**
   * Fetch and build series for one product+metric+period combination using shadow layer.
   * Returns [{x, y, date}] sorted ascending by date.
   * startDate/endDate are ISO strings; pass SHADOW_WIDE_* for launch-align mode.
   */
  async function fetchShadowSeries(productId, metric, period, startDate, endDate) {
    if (!metric.shadow) return [];
    const sh = metric.shadow;

    if (sh.panel === 'revenue+addon') {
      // paying_users_iap: addon_revenue / arppu per date
      const [revRows, addonRows] = await Promise.all([
        fetchShadowAll(productId, 'revenue',       period, ''),
        fetchShadowAll(productId, 'addon_content', period, ''),
      ]);
      const addonByDate = new Map(addonRows.map(r => [r.date, r.metrics[sh.addonKey]]));
      return revRows
        .filter(r => {
          if (startDate && r.date < startDate) return false;
          if (endDate   && r.date > endDate)   return false;
          const rev  = r.metrics[sh.revenueKey];
          const arpu = addonByDate.get(r.date);
          return rev != null && arpu && arpu > 0;
        })
        .map(r => {
          const y = r.metrics[sh.revenueKey] / addonByDate.get(r.date);
          return { x: r.date, y, date: r.date };
        });
    }

    const rows = await fetchShadowAll(productId, sh.panel, period, sh.attr ?? '');
    // `derive` takes the per-row metrics object and returns a numeric value
    // (or null). Used when a metric is computed from several shadow fields
    // (e.g. NET revenue = gross - refunds, since the net_revenue field was
    // added recently and isn't backfilled across historical rows).
    if (typeof sh.derive === 'function') {
      return rows
        .filter(r => {
          if (startDate && r.date < startDate) return false;
          if (endDate   && r.date > endDate)   return false;
          const v = sh.derive(r.metrics);
          return v != null && !Number.isNaN(Number(v));
        })
        .map(r => ({ x: r.date, y: Number(sh.derive(r.metrics)), date: r.date }));
    }
    return buildSeriesFromShadow(rows, sh.key, startDate, endDate);
  }

  /**
   * Derive available week dates (period='week') for a metric across a set of products.
   * Used to populate the From/To range dropdowns — decoupled from the old snapshot model.
   */
  async function shadowAvailableWeeks(productIds, metric) {
    const sh = metric.shadow;
    if (!sh) return [];
    const panel = sh.panel === 'revenue+addon' ? 'revenue' : sh.panel;
    const attr  = sh.attr ?? '';
    const sets = await Promise.all(
      productIds.map(pid => fetchShadowAll(pid, panel, 'week', attr))
    );
    const dates = new Set();
    for (const rows of sets) for (const r of rows) dates.add(r.date);
    return [...dates].sort();
  }

  // Cached fetched data: Map<"productId|panel", snapshots[]>  (Section B still uses panel history)
  const dataCache = new Map();

  async function fetchPanelHistory(productId, panel) {
    const key = `${productId}|${panel}`;
    if (dataCache.has(key)) return dataCache.get(key);
    const url = `${API}/panels/${encodeURIComponent(productId)}/history?panel=${encodeURIComponent(panel)}&limit=${FETCH_LIMIT_WEEKS}`;
    const res = await fetch(url).then(r => r.json());
    const data = (res && res.data) || [];
    // Backend returns newest-first; reverse so oldest-first for time-series plotting.
    const sorted = [...data].sort((a, b) => String(a.snapshot_date).localeCompare(String(b.snapshot_date)));
    dataCache.set(key, sorted);
    return sorted;
  }

  /**
   * For composite metrics (paying_users_iap requires revenue + addon snapshots),
   * fetch both panels and merge by snapshot_date so the metric extractor can reach
   * both kpis arrays (one per source panel) and both ts_* fields.
   */
  async function fetchComposite(productId, metric) {
    if (metric.panel === 'revenue+addon') {
      const [rev, addon] = await Promise.all([
        fetchPanelHistory(productId, 'revenue'),
        fetchPanelHistory(productId, 'addon_content'),
      ]);
      const byDate = new Map(rev.map(r => [r.snapshot_date, { ...r, kpis_addon: null, ts_arppu: null }]));
      for (const a of addon) {
        const target = byDate.get(a.snapshot_date);
        if (target) {
          target.kpis_addon = a.kpis;
          target.ts_arppu = a.ts_arppu;
        }
      }
      return [...byDate.values()].filter(s => s.kpis_addon != null || metric.key !== 'paying_users_iap');
    }
    return fetchPanelHistory(productId, metric.panel);
  }

  /** Resolve a product's earliest tracked date (proxy for "launch date"). */
  function inferLaunchDate(snapshots) {
    if (!snapshots || !snapshots.length) return null;
    return snapshots[0].snapshot_date;
  }

  /** Extract series for one product+metric+granularity. Returns Array<{x, y, date}>. */
  function buildSeries(snapshots, metric, granularity) {
    if (!snapshots || !snapshots.length) return [];
    if (granularity === 'day') {
      // Day points come from ts_* JSON in WEEKLY snapshots only — monthly
      // snapshot ts_* arrays span the same days but were captured in a
      // different scrape window, so blending the two would double-count.
      const out = [];
      for (const s of snapshots.filter(isWeekly)) {
        const days = metric.day(s) || [];
        for (const d of days) {
          if (d.value != null && !Number.isNaN(d.value)) out.push({ x: d.date, y: d.value, date: d.date });
        }
      }
      const seen = new Set();
      return out.filter(r => seen.has(r.x) ? false : (seen.add(r.x), true));
    }
    if (granularity === 'month') {
      // Month points come from MONTHLY snapshots: one Meta-deduped KPI per
      // month-end. metric.week(s) reads from s.kpis JSON which Meta returns
      // populated for whatever date range the scrape used (week or month),
      // so the same extractor applies to both — no separate metric.month().
      return snapshots
        .filter(isMonthly)
        .map(s => ({ x: s.snapshot_date, y: metric.week(s), date: s.snapshot_date }))
        .filter(r => r.y != null && !Number.isNaN(r.y));
    }
    // 'week': weekly KPIs straight from the period_days=7 rows' kpis JSON.
    return snapshots
      .filter(isWeekly)
      .map(s => ({ x: s.snapshot_date, y: metric.week(s), date: s.snapshot_date }))
      .filter(r => r.y != null && !Number.isNaN(r.y));
  }

  /** Realign series so x-axis is "weeks since launch" instead of calendar date. */
  function realignToLaunch(series, launchDate, granularity) {
    if (!launchDate) return series;
    const launch = new Date(launchDate + 'T00:00:00');
    const stepMs = granularity === 'day' ? 86400000 : 7 * 86400000;
    return series.map(p => {
      const d = new Date(p.date + 'T00:00:00');
      const diff = Math.round((d - launch) / stepMs);
      return { ...p, x: diff };
    });
  }

  // ── Section 0: single-product, multi-metric on shared timeline ─────────────

  /** Stable per-metric line color, so a metric looks the same regardless of product. */
  const METRIC_COLORS = {
    reach:               '#3b82f6',  // blue
    clicks:              '#06b6d4',  // cyan
    conversions:         '#22c55e',  // green
    new_users:           '#84cc16',  // lime
    paying_users_iap:    '#fbbf24',  // amber
    paying_users_copies: '#f59e0b',  // orange
    active_users:        '#8b5cf6',  // violet
    retained_7d:         '#ec4899',  // pink
    retained_30d:        '#a855f7',  // purple
    resurrected_7d:      '#f43f5e',  // rose
    resurrected_30d:     '#e11d48',  // crimson
    total_revenue:       '#10b981',  // emerald
    arppu:               '#14b8a6',  // teal
  };

  function getProductType(productId) {
    const p = state.products.find(x => x.id === productId);
    return p && p.product_type ? p.product_type : 'paid';
  }

  function renderControls0() {
    const host = document.getElementById('compare-0-controls');
    if (!host) return;

    // Default product = Pixel Dungeon (richest history), or first product if not present
    if (!state.section0.productId && state.products.length) {
      const pd = state.products.find(p => p.id === '6743334779111805');
      state.section0.productId = pd ? pd.id : state.products[0].id;
    }
    const productId = state.section0.productId;
    const productType = getProductType(productId);

    // Drop metric selections that don't apply to the new product type
    state.section0.selectedMetricKeys = state.section0.selectedMetricKeys.filter(k => {
      const m = METRIC_BY_KEY[k];
      return m && m.applies.includes(productType);
    });
    // Re-seed defaults if everything got dropped
    if (!state.section0.selectedMetricKeys.length) {
      state.section0.selectedMetricKeys = ['reach', 'conversions', 'active_users']
        .filter(k => METRIC_BY_KEY[k] && METRIC_BY_KEY[k].applies.includes(productType));
    }

    const applicable = METRICS.filter(m => m.applies.includes(productType));
    const grouped = {
      funnel: applicable.filter(m => m.group === 'funnel'),
      lifecycle: applicable.filter(m => m.group === 'lifecycle'),
    };
    const metricCheckbox = m => `
      <label class="inline-flex items-center gap-1 text-xs px-2 py-1 bg-gray-800 rounded cursor-pointer hover:bg-gray-700">
        <input type="checkbox" class="compare-0-metric" data-key="${m.key}"
               ${state.section0.selectedMetricKeys.includes(m.key) ? 'checked' : ''} />
        <span class="text-gray-200">${escapeHtml(m.label)}</span>
      </label>`;

    host.innerHTML = `
      <div class="flex flex-wrap items-center gap-3 mb-3">
        <label class="text-xs text-gray-500">产品:</label>
        <select id="compare-0-product" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
          ${state.products.map(p => `<option value="${p.id}" ${p.id === productId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
        </select>
        <label class="text-xs text-gray-500">颗粒度:</label>
        <div class="flex rounded overflow-hidden text-xs">
          ${renderGranularityPill('compare-0-gran', state.section0.granularity)}
        </div>
        <span class="text-xs text-gray-500">已选 ${state.section0.selectedMetricKeys.length} 个指标</span>
      </div>
      <div class="mb-2">
        <div class="text-xs text-gray-500 mb-1">funnel · 曝光转化漏斗</div>
        <div class="flex flex-wrap gap-1">${grouped.funnel.map(metricCheckbox).join('')}</div>
      </div>
      <div class="mb-3">
        <div class="text-xs text-gray-500 mb-1">lifecycle · 活跃留存变现</div>
        <div class="flex flex-wrap gap-1">${grouped.lifecycle.map(metricCheckbox).join('')}</div>
      </div>
      ${renderRangeRow('compare-0', state.availableWeeks0, state.section0.rangeStart, state.section0.rangeEnd)}
    `;

    host.querySelector('#compare-0-product').addEventListener('change', e => {
      state.section0.productId = e.target.value;
      // Reset range so it re-derives from the new product's available weeks
      state.section0.rangeStart = null;
      state.section0.rangeEnd = null;
      renderControls0();
      renderCharts0();
    });
    host.querySelectorAll('.compare-0-metric').forEach(el => {
      el.addEventListener('change', () => {
        const key = el.getAttribute('data-key');
        const set = new Set(state.section0.selectedMetricKeys);
        if (el.checked) set.add(key); else set.delete(key);
        state.section0.selectedMetricKeys = [...set];
        renderControls0();
        renderCharts0();
      });
    });
    host.querySelectorAll('.compare-0-gran').forEach(el => {
      el.addEventListener('click', () => {
        state.section0.granularity = el.getAttribute('data-gran');
        renderControls0();
        renderCharts0();
      });
    });
    bindRangeRow('compare-0', state.availableWeeks0, (start, end) => {
      state.section0.rangeStart = start;
      state.section0.rangeEnd = end;
      renderControls0();
      renderCharts0();
    });
  }

  async function renderCharts0() {
    const host = document.getElementById('compare-0-chart');
    const tableHost = document.getElementById('compare-0-table');
    if (!host) return;
    const productId = state.section0.productId;
    if (!productId) { host.innerHTML = ''; if (tableHost) tableHost.innerHTML = ''; return; }

    // Use a "spine" metric (active_users) to derive the available weeks dropdown.
    const spineMetric = METRIC_BY_KEY['active_users'];
    state.availableWeeks0 = await shadowAvailableWeeks([productId], spineMetric);
    if (!state.section0.rangeStart || !state.availableWeeks0.includes(state.section0.rangeStart)
        || !state.section0.rangeEnd || !state.availableWeeks0.includes(state.section0.rangeEnd)) {
      const d = defaultRangeFromWeeks(state.availableWeeks0);
      state.section0.rangeStart = d.start;
      state.section0.rangeEnd = d.end;
      renderControls0();
    }

    const productType = getProductType(productId);
    const selectedMetrics = state.section0.selectedMetricKeys
      .map(k => METRIC_BY_KEY[k])
      .filter(m => m && m.applies.includes(productType));

    // Dispose any previous ECharts instance on this host before rewriting
    // innerHTML — otherwise the next echarts.init returns a ghost instance
    // whose canvas has been wiped out, and the chart never appears.
    const prev0 = echarts.getInstanceByDom(host);
    if (prev0) prev0.dispose();

    if (!selectedMetrics.length) {
      host.innerHTML = '<div class="text-sm text-gray-500 text-center py-12">请勾选至少一个指标</div>';
      if (tableHost) tableHost.innerHTML = '';
      return;
    }

    host.innerHTML = '<div class="text-xs text-gray-500 py-12 text-center">loading…</div>';
    if (tableHost) tableHost.innerHTML = '';

    const period = state.section0.granularity === 'month' ? 'month'
                 : state.section0.granularity === 'day'   ? 'day'
                 : 'week';

    // Fetch all selected metrics in parallel (cached after first load).
    // Catch any individual-metric error so one bad metric doesn't break the
    // whole render — the failing metric just renders as an empty line.
    let metricsData;
    try {
      metricsData = await Promise.all(selectedMetrics.map(async m => ({
        metric: m,
        points: await fetchShadowSeries(productId, m, period, state.section0.rangeStart, state.section0.rangeEnd).catch(err => {
          console.warn(`[section0] fetch failed for ${m.key}:`, err);
          return [];
        }),
      })));
    } catch (err) {
      console.error('[section0] render failed:', err);
      host.innerHTML = `<div class="text-sm text-red-400 text-center py-12">加载失败: ${escapeHtml(err && err.message ? err.message : String(err))}</div>`;
      return;
    }

    // Union of all x values across the selected metrics, sorted ascending
    const xs = [...new Set(metricsData.flatMap(d => d.points.map(p => p.x)))]
      .sort((a, b) => String(a).localeCompare(String(b)));

    if (!xs.length) {
      host.innerHTML = '<div class="text-sm text-gray-500 text-center py-12">所选范围内无数据</div>';
      if (tableHost) tableHost.innerHTML = '';
      return;
    }

    // Build normalized series (% of max for each metric, so all share 0-100 Y axis).
    // Stash the raw value as ECharts data {value, raw} so tooltip can show both.
    const series = metricsData.map(({ metric, points }) => {
      const byX = new Map(points.map(p => [p.x, p.y]));
      const raws = xs.map(x => byX.has(x) ? byX.get(x) : null);
      const nonNull = raws.filter(v => v != null && Number.isFinite(v));
      const max = nonNull.length ? Math.max(...nonNull.map(Math.abs)) : 0;
      const normed = raws.map(v => (v == null || !max) ? null : (v / max) * 100);
      const data = normed.map((v, i) => ({ value: v, raw: raws[i] }));
      const color = METRIC_COLORS[metric.key] || '#94a3b8';
      return {
        name: metric.label,
        metricKey: metric.key,
        type: 'line',
        data,
        connectNulls: true,
        smooth: true,
        symbol: 'circle',
        symbolSize: 4,
        itemStyle: { color },
        lineStyle: { color, width: 2 },
      };
    });

    const xa = buildCompareXAxes(xs, { fontSize: 11 });
    const xAxes = Array.isArray(xa.xAxis)
      ? xa.xAxis.map(x => ({ ...x, axisLabel: { color: '#64748b', fontSize: 11, ...(x.axisLabel || {}) } }))
      : { ...xa.xAxis, axisLabel: { color: '#64748b', fontSize: 11, ...(xa.xAxis.axisLabel || {}) } };

    host.innerHTML = '';
    const chart = echarts.init(host, null, { renderer: 'canvas' });
    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        backgroundColor: '#1e2235',
        borderColor: '#2a2d3e',
        textStyle: { color: '#e2e8f0' },
        formatter: params => {
          if (!Array.isArray(params) || !params.length) return '';
          const head = `<div style="margin-bottom:4px;color:#cbd5e1;font-size:11px">${params[0].axisValueLabel ?? params[0].name ?? ''}</div>`;
          const body = params.map(s => {
            const m = METRIC_BY_KEY[s.seriesName] || selectedMetrics.find(x => x.label === s.seriesName);
            const raw = s.data && s.data.raw != null ? fmtMetricValue(m, s.data.raw) : '—';
            const pct = s.value != null ? `${Math.round(s.value)}%` : '—';
            return `${s.marker}${escapeHtml(s.seriesName)}: <b>${raw}</b> <span style="color:#94a3b8">(${pct} of max)</span>`;
          }).join('<br/>');
          return head + body;
        },
      },
      legend: {
        type: 'scroll', top: 0,
        textStyle: { color: '#cbd5e1' },
        pageTextStyle: { color: '#94a3b8' },
      },
      grid: { left: 56, right: 24, top: 40, bottom: 36 + (xa.extraGridBottom || 0), containLabel: true },
      xAxis: xAxes,
      yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        axisLabel: { color: '#64748b', fontSize: 11, formatter: v => `${v}%` },
        splitLine: { lineStyle: { color: '#1e2235' } },
      },
      series,
    });

    if (tableHost) drawTable0(tableHost, xs, metricsData);
  }

  function drawTable0(host, xs, metricsData) {
    if (!xs.length || !metricsData.length) {
      host.innerHTML = '<div class="text-xs text-gray-500 text-center py-3">no data</div>';
      return;
    }
    // Show most recent 12 dates (descending for readability — newest at top)
    const orderedXs = [...xs].reverse().slice(0, 12);
    let html = `<table class="w-full text-left text-gray-300">
      <thead><tr class="border-b border-gray-800">
        <th class="py-1 pr-2">日期/周</th>
        ${metricsData.map(d => {
          const color = METRIC_COLORS[d.metric.key] || '#9ca3af';
          return `<th class="py-1 pr-2 whitespace-nowrap" style="color: ${color}">${escapeHtml(d.metric.label)}</th>`;
        }).join('')}
      </tr></thead><tbody>`;
    for (const x of orderedXs) {
      html += `<tr class="border-b border-gray-900/60">
        <td class="py-1 pr-2 text-gray-500 whitespace-nowrap">${x}</td>
        ${metricsData.map(d => {
          const pt = d.points.find(p => p.x === x);
          return `<td class="py-1 pr-2 whitespace-nowrap">${pt ? fmtMetricValue(d.metric, pt.y) : '—'}</td>`;
        }).join('')}
      </tr>`;
    }
    html += '</tbody></table>';
    host.innerHTML = html;
  }

  // ── Section A: cross-product, same-dimension ────────────────────────────────

  function renderControlsA() {
    const host = document.getElementById('compare-a-controls');
    if (!host) return;
    const products = state.products;
    const m = METRIC_BY_KEY[state.sectionA.metricKey];
    const compatible = pid => {
      const p = products.find(x => x.id === pid);
      if (!p) return false;
      return m.applies.includes(p.product_type);
    };
    // Drop incompatible products from selection silently.
    for (const pid of [...state.sectionA.selectedProductIds]) {
      if (!compatible(pid)) state.sectionA.selectedProductIds.delete(pid);
    }
    // Default-select first compatible if nothing chosen.
    if (state.sectionA.selectedProductIds.size === 0) {
      const first = products.find(p => m.applies.includes(p.product_type));
      if (first) state.sectionA.selectedProductIds.add(first.id);
    }

    const productsHtml = products.map(p => {
      const ok = m.applies.includes(p.product_type);
      const checked = state.sectionA.selectedProductIds.has(p.id);
      const disabled = ok ? '' : 'opacity-40 cursor-not-allowed';
      return `<label class="${disabled} flex items-center gap-1 text-xs text-gray-300 px-2 py-1 rounded
              ${checked ? 'bg-gray-700' : 'bg-gray-800 hover:bg-gray-700'}">
        <input type="checkbox" data-pid="${p.id}" ${checked ? 'checked' : ''} ${ok ? '' : 'disabled'}
          class="compare-a-product accent-blue-500">
        <span style="color: ${PRODUCT_COLORS[p.id] || '#9ca3af'}">●</span>
        <span>${escapeHtml(p.name)}</span>
        <span class="text-gray-500">(${productTypeShort(p.product_type)})</span>
      </label>`;
    }).join('');

    const metricsHtml = ['funnel', 'lifecycle'].map(group => {
      const groupLabel = group === 'funnel' ? '漏斗' : '留存变现';
      const opts = METRICS.filter(x => x.group === group)
        .map(x => `<option value="${x.key}" ${x.key === state.sectionA.metricKey ? 'selected' : ''}>${x.label}</option>`).join('');
      return `<optgroup label="${groupLabel}">${opts}</optgroup>`;
    }).join('');

    host.innerHTML = `
      <div class="flex flex-wrap items-center gap-3 mb-2">
        <span class="text-xs text-gray-500">产品 (${state.sectionA.selectedProductIds.size}):</span>
        <div class="flex flex-wrap gap-1">${productsHtml}</div>
      </div>
      <div class="flex flex-wrap items-center gap-3 mb-2">
        <label class="text-xs text-gray-500">指标:</label>
        <select id="compare-a-metric" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
          ${metricsHtml}
        </select>
        <label class="text-xs text-gray-500">颗粒度:</label>
        <div class="flex rounded overflow-hidden text-xs">
          ${renderGranularityPill('compare-a-gran', state.sectionA.granularity)}
        </div>
        <label class="text-xs text-gray-500">时间对齐:</label>
        <select id="compare-a-align" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
          <option value="calendar" ${state.sectionA.timeAlign === 'calendar' ? 'selected' : ''}>日历对齐</option>
          <option value="launch" ${state.sectionA.timeAlign === 'launch' ? 'selected' : ''}>上线对齐</option>
        </select>
      </div>
      ${renderRangeRow('compare-a', state.availableWeeksA, state.sectionA.rangeStart, state.sectionA.rangeEnd)}
    `;

    host.querySelectorAll('.compare-a-product').forEach(el => {
      el.addEventListener('change', () => {
        const pid = el.getAttribute('data-pid');
        if (el.checked) state.sectionA.selectedProductIds.add(pid);
        else state.sectionA.selectedProductIds.delete(pid);
        renderChartA();
      });
    });
    host.querySelector('#compare-a-metric').addEventListener('change', e => {
      state.sectionA.metricKey = e.target.value;
      renderControlsA();
      renderChartA();
    });
    host.querySelector('#compare-a-align').addEventListener('change', e => {
      state.sectionA.timeAlign = e.target.value;
      renderChartA();
    });
    host.querySelectorAll('.compare-a-gran').forEach(el => {
      el.addEventListener('click', () => {
        const g = el.getAttribute('data-gran');
        state.sectionA.granularity = g;
        renderControlsA();
        renderChartA();
      });
    });
    bindRangeRow('compare-a', state.availableWeeksA, (start, end) => {
      state.sectionA.rangeStart = start;
      state.sectionA.rangeEnd = end;
      renderControlsA();
      renderChartA();
    });
  }

  /**
   * Render the date-range control row (preset buttons + From/To dropdowns), styled
   * to match the single-product page so the page feels consistent.
   * `prefix` is the id prefix (compare-a / compare-b) so the two sections coexist.
   */
  function renderRangeRow(prefix, weeks, currentStart, currentEnd) {
    if (!weeks.length) {
      return `<div class="text-xs text-gray-500">范围: 加载中…</div>`;
    }
    const presets = [
      { v: 4, label: '4W' }, { v: 12, label: '12W' }, { v: 26, label: '26W' },
      { v: 52, label: '52W' }, { v: 'all', label: 'All' },
    ];
    const presetHtml = presets.map(p => {
      const r = applyWeeksPreset(weeks, p.v);
      const active = currentStart === r.start && currentEnd === r.end;
      const cls = active
        ? 'bg-blue-600 text-white'
        : 'bg-gray-800 text-gray-400 hover:bg-gray-700';
      return `<button data-preset="${p.v}" class="${prefix}-preset px-2 py-0.5 rounded text-xs font-medium ${cls} transition-all">${p.label}</button>`;
    }).join('');
    const optHtml = weeks.map(s => {
      const monday = addDaysIso(s, -6);
      const fmt = d => {
        const dt = new Date(d + 'T00:00:00');
        return dt.toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
      };
      return `<option value="${s}">${fmt(monday)} – ${fmt(s)}</option>`;
    }).join('');
    return `<div class="flex flex-wrap items-center gap-2 text-xs">
      <span class="text-gray-500">快速选择:</span>
      <div class="flex gap-1">${presetHtml}</div>
      <span class="text-gray-500 ml-2">From</span>
      <select id="${prefix}-from" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
        ${optHtml.replace(`value="${currentStart}"`, `value="${currentStart}" selected`)}
      </select>
      <span class="text-gray-500">To</span>
      <select id="${prefix}-to" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
        ${optHtml.replace(`value="${currentEnd}"`, `value="${currentEnd}" selected`)}
      </select>
    </div>`;
  }

  function bindRangeRow(prefix, weeks, onChange) {
    document.querySelectorAll(`.${prefix}-preset`).forEach(el => {
      el.addEventListener('click', () => {
        const v = el.getAttribute('data-preset');
        const r = applyWeeksPreset(weeks, v === 'all' ? 'all' : Number(v));
        onChange(r.start, r.end);
      });
    });
    const fromEl = document.getElementById(`${prefix}-from`);
    const toEl = document.getElementById(`${prefix}-to`);
    if (fromEl) fromEl.addEventListener('change', () => {
      let start = fromEl.value, end = toEl.value;
      if (start > end) end = start;  // keep start <= end
      onChange(start, end);
    });
    if (toEl) toEl.addEventListener('change', () => {
      let start = fromEl.value, end = toEl.value;
      if (end < start) start = end;
      onChange(start, end);
    });
  }

  function renderGranularityPill(cls, current) {
    const opts = [
      { v: 'day', label: '按周(日颗粒度)' },
      { v: 'week', label: '按月(周颗粒度)' },
      { v: 'month', label: '按年(月颗粒度)' },
    ];
    return opts.map(o => {
      const active = o.v === current;
      const base = 'px-2 py-1';
      const cls2 = active ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700';
      return `<button data-gran="${o.v}" class="${cls} ${base} ${cls2}">${o.label}</button>`;
    }).join('');
  }

  async function renderChartA() {
    const host = document.getElementById('compare-a-chart');
    const tableHost = document.getElementById('compare-a-table');
    if (!host) return;
    const m = METRIC_BY_KEY[state.sectionA.metricKey];
    if (!m) return;

    const ids = [...state.sectionA.selectedProductIds];
    if (!ids.length) {
      host.innerHTML = `<div class="text-sm text-gray-500 text-center py-12">请勾选至少一个产品</div>`;
      tableHost.innerHTML = '';
      return;
    }

    host.innerHTML = `<div class="text-xs text-gray-500 py-12 text-center">loading…</div>`;
    tableHost.innerHTML = '';

    // ── Shadow-layer data fetch ──────────────────────────────────────────────
    // period maps granularity → shadow period tag.
    const period = state.sectionA.granularity === 'month' ? 'month'
                 : state.sectionA.granularity === 'day'   ? 'day'
                 : 'week';

    // For launch-align we need the full history to compute the launch date;
    // pass a wide range so the shadow cache fetches everything at once.
    const isLaunch = state.sectionA.timeAlign === 'launch';

    // Day-period: shadow rows are keyed by the actual calendar date (Mon–Sun).
    // The range pickers use week-end Sundays, so the first data day of the first
    // selected week is rangeStart − 6 (Monday).
    const queryStart = isLaunch ? SHADOW_WIDE_START
                     : period === 'day' ? addDaysIso(state.sectionA.rangeStart, -6)
                     : state.sectionA.rangeStart;
    const queryEnd   = isLaunch ? SHADOW_WIDE_END : state.sectionA.rangeEnd;

    // Fetch shadow series for each product (parallel, cached after first load).
    const seriesByPid = {};
    await Promise.all(ids.map(async pid => {
      seriesByPid[pid] = await fetchShadowSeries(pid, m, period, queryStart, queryEnd);
    }));

    // Refresh available weeks from shadow (period='week') — decoupled from snapshot model.
    const freshWeeks = await shadowAvailableWeeks(ids, m);
    state.availableWeeksA = freshWeeks;
    if (!state.sectionA.rangeStart || !state.sectionA.rangeEnd
        || !state.availableWeeksA.includes(state.sectionA.rangeStart)
        || !state.availableWeeksA.includes(state.sectionA.rangeEnd)) {
      const def = defaultRangeFromWeeks(state.availableWeeksA);
      state.sectionA.rangeStart = def.start;
      state.sectionA.rangeEnd = def.end;
    }

    const productsData = ids.map(pid => {
      let series = seriesByPid[pid] || [];
      if (isLaunch && series.length) {
        const launchDate = series[0].date;
        // Reuse existing realignToLaunch — granularity drives step size.
        series = realignToLaunch(series, launchDate, state.sectionA.granularity);
      }
      const product = state.products.find(p => p.id === pid);
      return { pid, name: product ? product.name : pid, series };
    });

    renderControlsA();
    drawChartA(host, productsData, m);
    drawTableA(tableHost, productsData, m);
  }

  function drawChartA(host, productsData, metric) {
    host.innerHTML = '<div class="w-full" style="height: 360px;" id="compare-a-echarts"></div>';
    const dom = document.getElementById('compare-a-echarts');
    const chart = echarts.init(dom, null, { renderer: 'canvas' });

    const allX = new Set();
    for (const p of productsData) for (const pt of p.series) allX.add(pt.x);
    const xs = [...allX].sort((a, b) =>
      typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b)));

    const series = productsData.map(p => {
      const byX = new Map(p.series.map(r => [r.x, r.y]));
      return {
        name: p.name,
        type: 'line',
        showSymbol: false,
        smooth: false,
        connectNulls: false,  // gap on missing data, per design decision
        data: xs.map(x => byX.has(x) ? byX.get(x) : null),
        lineStyle: { width: 2 },
        itemStyle: { color: PRODUCT_COLORS[p.pid] || '#94a3b8' },
      };
    });

    const xAxisLabel = state.sectionA.timeAlign === 'launch' ? '上线后第 N 周' : '日期';
    const xaA = buildCompareXAxes(xs, { name: xAxisLabel, nameGap: 28, nameTextStyle: { color: '#64748b', fontSize: 11 }, fontSize: 10 });
    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', backgroundColor: '#1e2235', borderColor: '#2a2d3e',
        textStyle: { color: '#e2e8f0' },
        formatter: params => {
          if (!Array.isArray(params) || !params.length) return '';
          const head = `<div style="margin-bottom:4px;color:#cbd5e1;font-size:11px">${params[0].axisValueLabel ?? params[0].name ?? ''}</div>`;
          const body = params.map(s => `${s.marker}${s.seriesName}: <b>${fmtMetricValue(metric, s.value)}</b>`).join('<br/>');
          return head + body;
        } },
      legend: { type: 'scroll', textStyle: { color: '#cbd5e1' }, pageTextStyle: { color: '#94a3b8' }, top: 0 },
      grid: { left: 56, right: 24, top: 40, bottom: 36 + xaA.extraGridBottom, containLabel: true },
      xAxis: xaA.xAxis,
      yAxis: { type: 'value',
        axisLabel: { color: '#64748b', fontSize: 11,
          formatter: v => fmtMetricValue(metric, v) },
        splitLine: { lineStyle: { color: '#1e2235' } } },
      series,
    });
  }

  function drawTableA(host, productsData, metric) {
    if (!productsData.length || !productsData[0].series.length) {
      host.innerHTML = '<div class="text-xs text-gray-500 text-center py-3">no data</div>';
      return;
    }
    const allX = new Set();
    for (const p of productsData) for (const pt of p.series) allX.add(pt.x);
    const xs = [...allX].sort((a, b) =>
      typeof a === 'number' && typeof b === 'number' ? b - a : String(b).localeCompare(String(a))).slice(0, 12);
    const fmtVal = v => fmtMetricValue(metric, v);
    let html = `<table class="w-full text-left text-gray-300">
      <thead><tr class="border-b border-gray-800">
        <th class="py-1 pr-2">${state.sectionA.timeAlign === 'launch' ? '周序号' : '日期/周'}</th>
        ${productsData.map(p => `<th class="py-1 pr-2" style="color: ${PRODUCT_COLORS[p.pid] || '#9ca3af'}">${escapeHtml(p.name)}</th>`).join('')}
      </tr></thead><tbody>`;
    for (const x of xs) {
      html += `<tr class="border-b border-gray-900/60">
        <td class="py-1 pr-2 text-gray-500">${x}</td>
        ${productsData.map(p => {
          const found = p.series.find(r => r.x === x);
          return `<td class="py-1 pr-2">${fmtVal(found ? found.y : null)}</td>`;
        }).join('')}
      </tr>`;
    }
    html += '</tbody></table>';
    host.innerHTML = html;
  }

  // ── Section B: pair-coupling, cross-dimension ───────────────────────────────

  function renderControlsB() {
    const host = document.getElementById('compare-b-controls');
    if (!host) return;

    const metricOpt = (m, applies) =>
      METRICS.filter(x => x.applies.some(a => applies.includes(a)))
        .map(x => `<option value="${x.key}" ${x.key === m ? 'selected' : ''}>${x.label}</option>`).join('');

    host.innerHTML = `
      <div class="flex flex-wrap items-center gap-3 mb-2">
        <label class="text-xs text-gray-500">免费侧指标:</label>
        <select id="compare-b-free" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
          ${metricOpt(state.sectionB.freeMetricKey, ['free_referral', 'free_iap', 'paid'])}
        </select>
        <label class="text-xs text-gray-500">付费侧指标:</label>
        <select id="compare-b-paid" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
          ${metricOpt(state.sectionB.paidMetricKey, ['paid', 'free_iap'])}
        </select>
        <label class="text-xs text-gray-500">颗粒度:</label>
        <div class="flex rounded overflow-hidden text-xs">
          ${renderGranularityPill('compare-b-gran', state.sectionB.granularity)}
        </div>
        <label class="text-xs text-gray-500">付费侧滞后:</label>
        <select id="compare-b-lag" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
          ${[0, 1, 2, 3, 4].map(n => `<option value="${n}" ${n === state.sectionB.lagWeeks ? 'selected' : ''}>${n} 周</option>`).join('')}
        </select>
        <label class="text-xs text-gray-500">图表:</label>
        <div class="flex rounded overflow-hidden text-xs">
          <button data-mode="stacked" class="compare-b-mode px-2 py-1 ${state.sectionB.chartMode === 'stacked' ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}">小倍数图</button>
          <button data-mode="scatter" class="compare-b-mode px-2 py-1 ${state.sectionB.chartMode === 'scatter' ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}">散点图</button>
        </div>
      </div>
      ${renderRangeRow('compare-b', state.availableWeeksB, state.sectionB.rangeStart, state.sectionB.rangeEnd)}
      <div class="text-xs text-gray-500 mt-2">⚠️ 同向变化反映相关，不直接证明因果链方向；共同混杂因子（节假日、Meta 活动）可能造成共动。</div>
    `;

    host.querySelector('#compare-b-free').addEventListener('change', e => {
      state.sectionB.freeMetricKey = e.target.value;
      renderPairsB();
    });
    host.querySelector('#compare-b-paid').addEventListener('change', e => {
      state.sectionB.paidMetricKey = e.target.value;
      renderPairsB();
    });
    host.querySelector('#compare-b-lag').addEventListener('change', e => {
      state.sectionB.lagWeeks = Number(e.target.value);
      renderPairsB();
    });
    host.querySelectorAll('.compare-b-gran').forEach(el => {
      el.addEventListener('click', () => {
        const g = el.getAttribute('data-gran');
        state.sectionB.granularity = g;
        renderControlsB();
        renderPairsB();
      });
    });
    host.querySelectorAll('.compare-b-mode').forEach(el => {
      el.addEventListener('click', () => {
        state.sectionB.chartMode = el.getAttribute('data-mode');
        renderControlsB();
        renderPairsB();
      });
    });
    bindRangeRow('compare-b', state.availableWeeksB, (start, end) => {
      state.sectionB.rangeStart = start;
      state.sectionB.rangeEnd = end;
      renderControlsB();
      renderPairsB();
    });
  }

  async function renderPairsB() {
    const host = document.getElementById('compare-b-pairs');
    if (!host) return;
    host.innerHTML = '<div class="text-xs text-gray-500 py-6 text-center">loading…</div>';

    // Pre-warm cache for all pair products so the union of available weeks is
    // accurate when we render the From/To dropdowns.
    const freeMetric = METRIC_BY_KEY[state.sectionB.freeMetricKey];
    const paidMetric = METRIC_BY_KEY[state.sectionB.paidMetricKey];
    const allByPid = {};
    for (const pair of PRODUCT_PAIRS) {
      allByPid[pair.freeId] = await fetchComposite(pair.freeId, freeMetric);
      allByPid[pair.paidId] = await fetchComposite(pair.paidId, paidMetric);
    }
    state.availableWeeksB = unionWeeks(allByPid);
    if (!state.sectionB.rangeStart || !state.sectionB.rangeEnd
        || !state.availableWeeksB.includes(state.sectionB.rangeStart)
        || !state.availableWeeksB.includes(state.sectionB.rangeEnd)) {
      const def = defaultRangeFromWeeks(state.availableWeeksB);
      state.sectionB.rangeStart = def.start;
      state.sectionB.rangeEnd = def.end;
    }
    renderControlsB();  // refresh controls now that availableWeeksB is populated

    const blocks = await Promise.all(PRODUCT_PAIRS.map(p => buildPairBlock(p)));
    host.innerHTML = blocks.join('');
    blocks.forEach((_, i) => {
      const pair = PRODUCT_PAIRS[i];
      drawPairChart(pair);
    });
  }

  async function buildPairBlock(pair) {
    return `<div class="bg-gray-900/40 border border-gray-800 rounded-lg p-3">
      <div class="flex items-center justify-between mb-2">
        <h3 class="text-sm font-semibold text-white">${pair.label}</h3>
        <div class="text-xs text-gray-500">free=${getProductName(pair.freeId)} · paid=${getProductName(pair.paidId)}</div>
      </div>
      <div id="compare-b-pair-${pair.id}" style="min-height: 360px;"></div>
    </div>`;
  }

  async function drawPairChart(pair) {
    const dom = document.getElementById(`compare-b-pair-${pair.id}`);
    if (!dom) return;
    const freeMetric = METRIC_BY_KEY[state.sectionB.freeMetricKey];
    const paidMetric = METRIC_BY_KEY[state.sectionB.paidMetricKey];
    const freeProd = state.products.find(p => p.id === pair.freeId);
    const paidProd = state.products.find(p => p.id === pair.paidId);

    // PRODUCT_PAIRS is hard-coded; if a product was renamed / deleted /
    // never added to the products table, render a friendly placeholder
    // instead of crashing on the .product_type read.
    if (!freeProd || !paidProd) {
      const missing = [
        !freeProd && `freeId=${pair.freeId}`,
        !paidProd && `paidId=${pair.paidId}`,
      ].filter(Boolean).join(', ');
      dom.innerHTML = `<div class="text-xs text-gray-500 py-6 text-center">配对 ${escapeHtml(pair.label)} 缺失产品 (${escapeHtml(missing)})</div>`;
      return;
    }

    if (!freeMetric.applies.includes(freeProd.product_type)) {
      dom.innerHTML = `<div class="text-xs text-gray-500 py-6 text-center">免费侧指标 "${escapeHtml(freeMetric.label)}" 不适用 ${escapeHtml(freeProd.product_type)}</div>`;
      return;
    }
    if (!paidMetric.applies.includes(paidProd.product_type)) {
      dom.innerHTML = `<div class="text-xs text-gray-500 py-6 text-center">付费侧指标 "${escapeHtml(paidMetric.label)}" 不适用 ${escapeHtml(paidProd.product_type)}</div>`;
      return;
    }

    const [freeSnapAll, paidSnapAll] = await Promise.all([
      fetchComposite(pair.freeId, freeMetric),
      fetchComposite(pair.paidId, paidMetric),
    ]);
    // Filter to user-selected calendar range so both sides plot the same window.
    const freeSnap = filterSnapshotsByRange(freeSnapAll, state.sectionB.rangeStart, state.sectionB.rangeEnd);
    const paidSnap = filterSnapshotsByRange(paidSnapAll, state.sectionB.rangeStart, state.sectionB.rangeEnd);

    let freeSeries = buildSeries(freeSnap, freeMetric, state.sectionB.granularity);
    let paidSeries = buildSeries(paidSnap, paidMetric, state.sectionB.granularity);

    // Apply lag: shift paid series x-axis backward by N units so paid[t+lag] aligns with free[t].
    if (state.sectionB.lagWeeks > 0) paidSeries = shiftSeriesBackward(paidSeries, state.sectionB.lagWeeks, state.sectionB.granularity);

    if (state.sectionB.chartMode === 'stacked') drawStackedSmallMultiples(dom, pair, freeSeries, paidSeries, freeMetric, paidMetric);
    else drawScatter(dom, pair, freeSeries, paidSeries, freeMetric, paidMetric);
  }

  function shiftSeriesBackward(series, n, granularity) {
    const stepMs = granularity === 'day' ? 86400000 : 7 * 86400000;
    return series.map(p => {
      const d = new Date(p.x + 'T00:00:00');
      d.setTime(d.getTime() - n * stepMs);
      const y = d.getFullYear();
      const mo = String(d.getMonth() + 1).padStart(2, '0');
      const da = String(d.getDate()).padStart(2, '0');
      return { ...p, x: `${y}-${mo}-${da}` };
    });
  }

  function drawStackedSmallMultiples(dom, pair, freeSeries, paidSeries, freeMetric, paidMetric) {
    dom.innerHTML = `
      <div id="compare-b-${pair.id}-free" style="height: 180px;"></div>
      <div id="compare-b-${pair.id}-paid" style="height: 180px;"></div>
    `;
    const allX = new Set();
    for (const p of freeSeries) allX.add(p.x);
    for (const p of paidSeries) allX.add(p.x);
    const xs = [...allX].sort((a, b) => String(a).localeCompare(String(b)));

    const xaB = buildCompareXAxes(xs, { fontSize: 9 });
    const optsFor = (series, metric, color, title) => {
      const byX = new Map(series.map(r => [r.x, r.y]));
      return {
        backgroundColor: 'transparent',
        title: { text: title, textStyle: { color: '#cbd5e1', fontSize: 12 }, left: 8, top: 4 },
        tooltip: { trigger: 'axis',
          formatter: params => {
            if (!Array.isArray(params) || !params.length) return '';
            const head = `<div style="margin-bottom:4px;color:#cbd5e1;font-size:11px">${params[0].axisValueLabel ?? params[0].name ?? ''}</div>`;
            const body = params.map(s => `${s.marker}${s.seriesName ?? title}: <b>${fmtMetricValue(metric, s.value)}</b>`).join('<br/>');
            return head + body;
          } },
        grid: { left: 56, right: 16, top: 28, bottom: 24 + xaB.extraGridBottom, containLabel: true },
        xAxis: xaB.xAxis,
        yAxis: { type: 'value',
          axisLabel: { color: '#64748b', fontSize: 10,
            formatter: v => fmtMetricValue(metric, v) },
          splitLine: { lineStyle: { color: '#1e2235' } } },
        series: [{
          type: 'line', showSymbol: false, smooth: false, connectNulls: false,
          data: xs.map(x => byX.has(x) ? byX.get(x) : null),
          lineStyle: { color, width: 2 }, itemStyle: { color },
        }],
      };
    };

    const freeColor = PRODUCT_COLORS[pair.freeId] || '#06b6d4';
    const paidColor = PRODUCT_COLORS[pair.paidId] || '#3b82f6';
    echarts.init(document.getElementById(`compare-b-${pair.id}-free`)).setOption(
      optsFor(freeSeries, freeMetric, freeColor, `${getProductName(pair.freeId)}: ${freeMetric.label}`)
    );
    echarts.init(document.getElementById(`compare-b-${pair.id}-paid`)).setOption(
      optsFor(paidSeries, paidMetric, paidColor, `${getProductName(pair.paidId)}: ${paidMetric.label}${state.sectionB.lagWeeks ? ` (滞后 ${state.sectionB.lagWeeks} 周)` : ''}`)
    );
  }

  function drawScatter(dom, pair, freeSeries, paidSeries, freeMetric, paidMetric) {
    dom.innerHTML = `<div id="compare-b-${pair.id}-scatter" style="height: 360px;"></div>`;
    // Inner-join by x (date or week label).
    const paidByX = new Map(paidSeries.map(r => [r.x, r.y]));
    const points = freeSeries
      .filter(r => paidByX.has(r.x))
      .map(r => [r.y, paidByX.get(r.x), r.x]);

    if (!points.length) {
      dom.innerHTML = `<div class="text-xs text-gray-500 py-6 text-center">两侧没有重合的时间点（lag 设置可能太大）</div>`;
      return;
    }
    const freeColor = PRODUCT_COLORS[pair.freeId] || '#06b6d4';

    echarts.init(document.getElementById(`compare-b-${pair.id}-scatter`)).setOption({
      backgroundColor: 'transparent',
      tooltip: { formatter: p => `${p.value[2]}<br>${freeMetric.label}: ${fmtMetricValue(freeMetric, p.value[0])}<br>${paidMetric.label}: ${fmtMetricValue(paidMetric, p.value[1])}` },
      grid: { left: 56, right: 24, top: 24, bottom: 40, containLabel: true },
      xAxis: { type: 'value', name: `${freeMetric.label} (${getProductName(pair.freeId)})`,
        nameLocation: 'middle', nameGap: 28, nameTextStyle: { color: '#64748b' },
        axisLabel: { color: '#64748b', formatter: v => fmtMetricValue(freeMetric, v) }, splitLine: { lineStyle: { color: '#1e2235' } } },
      yAxis: { type: 'value', name: `${paidMetric.label} (${getProductName(pair.paidId)})`,
        nameLocation: 'middle', nameGap: 56, nameTextStyle: { color: '#64748b' },
        axisLabel: { color: '#64748b', formatter: v => fmtMetricValue(paidMetric, v) }, splitLine: { lineStyle: { color: '#1e2235' } } },
      series: [{
        type: 'scatter', symbolSize: 8,
        itemStyle: { color: freeColor, opacity: 0.8 },
        data: points,
      }],
    });
  }

  function getProductName(id) {
    const p = state.products.find(x => x.id === id);
    return p ? p.name : id;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Tab definitions — single source of truth. Each tab knows its pane id, the
   * tab button id, and the two render functions to run on activation.
   */
  const TABS = {
    single: { paneId: 'compare-pane-single', tabBtnId: 'compare-tab-single',
              render: async () => { renderControls0(); await renderCharts0(); } },
    multi:  { paneId: 'compare-pane-multi',  tabBtnId: 'compare-tab-multi',
              render: async () => { renderControlsA(); await renderChartA(); } },
    pair:   { paneId: 'compare-pane-pair',   tabBtnId: 'compare-tab-pair',
              render: async () => { renderControlsB(); await renderPairsB(); } },
  };

  /**
   * Switch the active compare tab. Updates tab-button styling, shows/hides panes,
   * disposes ECharts instances inside the leaving pane to free memory, and lazy-
   * renders the entering pane's content.
   */
  async function showCompareTab(name) {
    if (!TABS[name]) return;
    // Dispose ECharts instances in non-active panes so we don't pile up
    // canvases across tab switches.
    for (const [key, def] of Object.entries(TABS)) {
      if (key === name) continue;
      const pane = document.getElementById(def.paneId);
      if (!pane) continue;
      pane.querySelectorAll('div').forEach(el => {
        const inst = echarts.getInstanceByDom(el);
        if (inst) inst.dispose();
      });
    }
    // Update visibility + tab button styling
    for (const [key, def] of Object.entries(TABS)) {
      const pane = document.getElementById(def.paneId);
      const btn  = document.getElementById(def.tabBtnId);
      if (pane) pane.classList.toggle('hidden', key !== name);
      if (btn) {
        btn.classList.toggle('tab-active',   key === name);
        btn.classList.toggle('tab-inactive', key !== name);
      }
    }
    state.activeTab = name;
    await TABS[name].render();
  }

  async function activate({ products }) {
    state.products = products || [];
    if (!state.initialized) {
      state.initialized = true;
    }
    await showCompareTab(state.activeTab || 'single');
  }

  // Expose the tab switcher for the inline onclick handlers in index.html.
  window.showCompareTab = showCompareTab;

  window.ComparePage = {
    activate,
    showCompareTab,
    // Exposed for unit tests.
    _internals: {
      mapDaily, mapDailyTotalRevenueNet, kpiNumeric,
      computePayingUsersDaily, computePayingUsersWeek,
      buildSeries, realignToLaunch, shiftSeriesBackward,
      productTypeShort, addDaysIso, filterSnapshotsByRange, unionWeeks,
      defaultRangeFromWeeks, applyWeeksPreset,
      METRICS, METRIC_BY_KEY, PRODUCT_PAIRS, PRODUCT_COLORS,
      fetchShadowSeries, fetchShadowAll, shadowAvailableWeeks,
      SHADOW_WIDE_START, SHADOW_WIDE_END,
      renderGranularityPill, renderRangeRow, bindRangeRow,
      buildCompareXAxes, fmtMetricValue, escapeHtml,
    },
  };
})();
