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

  const EVENT_TYPE_META = {
    promotion: { label: '促销/打折', color: '#f59e0b' },
    advertising: { label: '广告投放', color: '#3b82f6' },
    release: { label: '版本更新', color: '#8b5cf6' },
    holiday: { label: '节日/平台活动', color: '#22c55e' },
    other: { label: '其他', color: '#94a3b8' },
  };

  /**
   * Metric registry.
   *
   * `shadow` describes how to read from the shadow_timeseries layer:
   *   panel  — which shadow panel to query
   *   key    — which metrics JSON key to extract
   *   attr   — funnel attribution (default: 'last-touch surface')
   *
   * The legacy `day/week/month` extractor functions are kept for Section B
   * (pair-coupling charts) which still reads from panel_* history.
   */
  const METRICS = [
    // ── 第一条线：曝光 → 转化漏斗 ──
    { key: 'reach', label: '曝光 (reach)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      shadow: { panel: 'funnel', key: 'reach', attr: 'last-touch surface' },
      day:   s => mapDaily(s.ts_funnel, 'reach'),
      week:  s => s.reach,
    },
    { key: 'clicks', label: '点击 (clicks)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      shadow: { panel: 'funnel', key: 'clicks', attr: 'last-touch surface' },
      day:   s => mapDaily(s.ts_funnel, 'clicks'),
      week:  s => s.clicks,
    },
    { key: 'conversions', label: '转化 (conversions)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      shadow: { panel: 'funnel', key: 'conversions', attr: 'last-touch surface' },
      day:   s => mapDaily(s.ts_funnel, 'conversions'),
      week:  s => s.conversions,
    },
    { key: 'wishlist_adds', label: '愿望单新增 (wishlist)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      shadow: { panel: 'funnel', key: 'wishlist_adds', attr: 'last-touch surface' },
      day:   s => mapDaily(s.ts_wishlist, 'adds'),
      week:  s => s.wishlist_adds,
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
  const ADDITIVE_METRIC_KEYS = new Set([
    'clicks', 'conversions', 'wishlist_adds', 'new_users',
    'paying_users_copies', 'total_revenue',
  ]);

  function metricAggregationKind(metricOrKey) {
    const key = typeof metricOrKey === 'string' ? metricOrKey : metricOrKey?.key;
    if (!key) return null;
    return ADDITIVE_METRIC_KEYS.has(key) ? 'additive' : 'nonadditive';
  }

  function metricLabelClass(metricOrKey) {
    return metricAggregationKind(metricOrKey) === 'additive'
      ? 'metric-additive-label'
      : 'metric-nonadditive-label';
  }

  const FUNNEL_SURFACE_METRICS = new Set(['reach', 'clicks', 'conversions', 'wishlist_adds']);
  const FUNNEL_SURFACE_BREAKDOWNS = [
    { key: 'all', label: '总和' },
    { key: 'Search', label: 'Search' },
    { key: 'Store', label: 'Store' },
  ];
  const REVENUE_BREAKDOWNS = [
    { key: 'all', label: '总收入' },
    { key: 'app', label: 'App 本体' },
    { key: 'addon', label: 'Add-on' },
  ];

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

  function monthStartIso(dateStr) {
    const d = new Date(dateStr + 'T12:00:00');
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    return `${y}-${mo}-01`;
  }

  function chartDateExtent(xs, period) {
    const dates = (xs || [])
      .filter(x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.slice(0, 10)))
      .map(x => x.slice(0, 10));
    if (!dates.length) return { min: null, max: null };
    const first = dates[0];
    const last = dates[dates.length - 1];
    const min = period === 'month' ? monthStartIso(first)
              : period === 'week'  ? addDaysIso(first, -6)
              : first;
    return { min, max: addDaysIso(last, 1) };
  }

  function buildTimeXAxis(xs, period) {
    const extent = chartDateExtent(xs, period);
    return {
      xAxis: {
        type: 'time',
        min: extent.min,
        max: extent.max,
        axisLine: { lineStyle: { color: '#2a2d3e' } },
        axisLabel: {
          color: '#64748b',
          fontSize: 11,
          formatter: value => {
            const d = new Date(value);
            if (Number.isNaN(d.getTime())) return '';
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return period === 'month' ? `${y}-${m}` : `${m}-${day}`;
          },
        },
      },
      extent,
      extraGridBottom: 0,
    };
  }

  function rangesOverlap(aStart, aEnd, bStart, bEnd) {
    return aStart <= bEnd && bStart <= aEnd;
  }

  function eventColor(ev) {
    return ev.color || (EVENT_TYPE_META[ev.event_type] ? EVENT_TYPE_META[ev.event_type].color : EVENT_TYPE_META.other.color);
  }

  function eventTypeLabel(type) {
    return EVENT_TYPE_META[type] ? EVENT_TYPE_META[type].label : EVENT_TYPE_META.other.label;
  }

  async function fetchProductEvents(productId, force = false) {
    if (!productId) return [];
    if (!force && state.eventsByProduct[productId]) return state.eventsByProduct[productId];
    const res = await fetch(`${API}/products/${encodeURIComponent(productId)}/events`).then(r => r.json());
    const data = (res && res.ok && Array.isArray(res.data)) ? res.data : [];
    const merged = mergeLocalEvents(productId, data);
    state.eventsByProduct[productId] = merged;
    return merged;
  }

  function isReadonlySnapshot() {
    return location.hostname.includes('netlify.app') || location.hostname.includes('netlify.live');
  }

  function localEventsKey(productId) {
    return `quest-datalens:local-events:${productId}`;
  }

  function readLocalEvents(productId) {
    try {
      const raw = localStorage.getItem(localEventsKey(productId));
      const data = raw ? JSON.parse(raw) : [];
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  function writeLocalEvents(productId, events) {
    localStorage.setItem(localEventsKey(productId), JSON.stringify(events || []));
  }

  function mergeLocalEvents(productId, serverEvents) {
    const byId = new Map();
    for (const ev of serverEvents || []) byId.set(Number(ev.id), ev);
    for (const ev of readLocalEvents(productId)) byId.set(Number(ev.id), ev);
    return [...byId.values()].sort((a, b) => String(a.start_date).localeCompare(String(b.start_date)));
  }

  function upsertLocalEvent(productId, payload, editingId) {
    const events = readLocalEvents(productId);
    const now = new Date().toISOString();
    const id = editingId ? Number(editingId) : -Date.now();
    const nextEvent = {
      ...payload,
      id,
      product_id: productId,
      created_at: payload.created_at || now,
      updated_at: now,
    };
    const idx = events.findIndex(ev => Number(ev.id) === id);
    if (idx >= 0) events[idx] = { ...events[idx], ...nextEvent };
    else events.push(nextEvent);
    writeLocalEvents(productId, events);
    return mergeLocalEvents(productId, state.eventsByProduct[productId] || []);
  }

  function deleteLocalEvent(productId, id) {
    const events = readLocalEvents(productId);
    const next = events.filter(ev => Number(ev.id) !== Number(id));
    if (next.length === events.length) return false;
    writeLocalEvents(productId, next);
    state.eventsByProduct[productId] = mergeLocalEvents(productId, (state.eventsByProduct[productId] || []).filter(ev => Number(ev.id) !== Number(id)));
    return true;
  }

  function clearEventsForProduct(productId) {
    writeLocalEvents(productId, []);
    state.eventsByProduct[productId] = [];
  }

  function isReadonlyMutationError(res) {
    return res && !res.ok && /read-only|readonly|mutations are disabled/i.test(String(res.error || ''));
  }

  function refreshLocalEvents(productId) {
    const serverEvents = (state.eventsByProduct[productId] || []).filter(ev => Number(ev.id) > 0);
    const data = mergeLocalEvents(productId, serverEvents);
    state.eventsByProduct[productId] = data;
    return data;
  }

  function visibleEventsForProduct(productId) {
    const events = state.eventsByProduct[productId] || [];
    return events.filter(ev => !state.section0.hiddenEventIds.has(Number(ev.id)));
  }

  function eventMarkAreas(productId, extent) {
    const bands = [];
    const events = visibleEventsForProduct(productId);
    for (const ev of events) {
      const eventStart = String(ev.start_date || '').slice(0, 10);
      const eventEnd = String(ev.end_date || '').slice(0, 10);
      if (!extent || !extent.min || !extent.max) continue;
      const eventEndExclusive = addDaysIso(eventEnd, 1);
      if (!rangesOverlap(eventStart, eventEndExclusive, extent.min, extent.max)) continue;
      const color = eventColor(ev);
      const areaStart = eventStart < extent.min ? extent.min : eventStart;
      const areaEnd = eventEndExclusive > extent.max ? extent.max : eventEndExclusive;
      bands.push([
        {
          name: ev.title,
          xAxis: areaStart,
          itemStyle: { color: color + '38', borderColor: color + 'cc', borderWidth: 1 },
          label: {
            show: true,
            position: 'insideTop',
            color: '#f8fafc',
            fontSize: 10,
            fontWeight: 700,
            backgroundColor: color,
            borderRadius: 3,
            padding: [2, 5],
            formatter: `${eventTypeLabel(ev.event_type)} · ${ev.title}`,
          },
        },
        { xAxis: areaEnd },
      ]);
    }
    return bands;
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
    availableDatesA: [],
    availableWeeksB: [],
    availableWeeks0: [],
    availableDates0: [],
    section0: {
      productId: null,                              // single product
      selectedMetricKeys: ['reach', 'conversions', 'active_users', 'total_revenue'],  // default set
      granularity: 'week',
      rangeStart: null,
      rangeEnd: null,
      hiddenEventIds: new Set(),
      editingEventId: null,
      splitMetricKey: null,
      comments: [],
      selectedCommentContext: null,
      youtubeVideos: [],
    },
    sectionA: {
      selectedProductIds: new Set(),
      metricKey: 'conversions',
      granularity: 'week',  // 'day' | 'week' | 'month' (month grayed in v1)
      timeAlign: 'calendar',  // 'calendar' | 'launch'
      rangeStart: null,  // ISO Sunday string
      rangeEnd: null,    // ISO Sunday string
      comments: [],
      selectedCommentContext: null,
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
    eventsByProduct: {},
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
    const series = buildSeriesFromShadow(rows, sh.key, startDate, endDate);
    if (
      (period === 'day' || period === 'week' || period === 'month')
      && sh.panel === 'funnel'
      && (sh.attr ?? '') === 'last-touch surface'
    ) {
      const fallbackRows = await fetchShadowAll(productId, 'funnel', period, 'event surface');
      const fallbackSeries = buildSeriesFromShadow(fallbackRows, sh.key, startDate, endDate);
      const byDate = new Map(series.map(point => [point.x, point]));
      let incompleteLastTouchWeeks = new Set();
      if (period === 'week') {
        const snapshots = await fetchPanelHistory(productId, 'funnel');
        incompleteLastTouchWeeks = new Set(
          snapshots
            .filter(s => s && s.period_days === 7 && s.attribution === 'last-touch surface')
            .filter(s => !Array.isArray(s.ts_funnel) || s.ts_funnel.length < 7)
            .map(s => s.snapshot_date),
        );
      }
      for (const point of fallbackSeries) {
        const current = byDate.get(point.x);
        if (!current || Number(current.y) === 0 || incompleteLastTouchWeeks.has(point.x)) byDate.set(point.x, point);
      }
      return [...byDate.values()].sort((a, b) => String(a.x).localeCompare(String(b.x)));
    }
    return series;
  }

  function breakdownOptionsForMetric(metric, period) {
    if (FUNNEL_SURFACE_METRICS.has(metric.key)) {
      return FUNNEL_SURFACE_BREAKDOWNS.map(opt => ({
        ...opt,
        disabled: opt.key !== 'all' && period !== 'week',
      }));
    }
    if (metric.key === 'total_revenue') return REVENUE_BREAKDOWNS;
    return [{ key: 'all', label: '总和' }];
  }

  function splitOptionsForMetric(metric, period) {
    const options = breakdownOptionsForMetric(metric, period)
      .filter(opt => opt.key !== 'all' && !opt.disabled);
    if (FUNNEL_SURFACE_METRICS.has(metric.key)) {
      options.sort((a, b) => {
        const order = { Store: 0, Search: 1 };
        return (order[a.key] ?? 99) - (order[b.key] ?? 99);
      });
    }
    return options;
  }

  function canSplitMetric(metric, period) {
    return splitOptionsForMetric(metric, period).length > 0;
  }

  function breakdownLabel(metric, key) {
    const period = state.section0.granularity === 'month' ? 'month'
                 : state.section0.granularity === 'day' ? 'day'
                 : 'week';
    const opt = breakdownOptionsForMetric(metric, period).find(x => x.key === key);
    return opt ? opt.label : '总和';
  }

  function seriesLabelForMetric(metric, breakdownKey) {
    return breakdownKey && breakdownKey !== 'all'
      ? `${metric.label} · ${breakdownLabel(metric, breakdownKey)}`
      : metric.label;
  }

  async function fetchFunnelSurfaceSeries(productId, metric, surface, startDate, endDate) {
    const snapshots = await fetchPanelHistory(productId, 'funnel');
    const surfaceMetric = metric.key === 'wishlist_adds' ? 'wishlist' : metric.key;
    return snapshots
      .filter(s => s && s.period_days === 7 && s.attribution === 'last-touch surface')
      .filter(s => {
        if (startDate && s.snapshot_date < startDate) return false;
        if (endDate && s.snapshot_date > endDate) return false;
        return Array.isArray(s.surface_totals);
      })
      .map(s => {
        const row = s.surface_totals.find(x => x && x.surface === surface);
        const y = row ? row[surfaceMetric] : null;
        return y == null || Number.isNaN(Number(y)) ? null : { x: s.snapshot_date, y: Number(y), date: s.snapshot_date };
      })
      .filter(Boolean)
      .sort((a, b) => String(a.x).localeCompare(String(b.x)));
  }

  async function fetchRevenueBreakdownSeries(productId, period, startDate, endDate, breakdownKey) {
    const rows = await fetchShadowAll(productId, 'revenue', period, '');
    const derive = breakdownKey === 'app'
      ? m => (m.app_sales_revenue == null ? null : Number(m.app_sales_revenue) - Number(m.app_refunds || 0))
      : m => (m.addon_revenue == null ? null : Number(m.addon_revenue) - Number(m.addon_refunds || 0));
    return rows
      .filter(r => {
        if (startDate && r.date < startDate) return false;
        if (endDate && r.date > endDate) return false;
        const v = derive(r.metrics);
        return v != null && !Number.isNaN(Number(v));
      })
      .map(r => ({ x: r.date, y: Number(derive(r.metrics)), date: r.date }));
  }

  async function fetchSection0Series(productId, metric, period, startDate, endDate) {
    return {
      metric,
      breakdownKey: 'all',
      seriesName: seriesLabelForMetric(metric, 'all'),
      points: await fetchShadowSeries(productId, metric, period, startDate, endDate),
    };
  }

  async function fetchSection0BreakdownSeries(productId, metric, period, startDate, endDate, breakdownKey) {
    if (FUNNEL_SURFACE_METRICS.has(metric.key) && breakdownKey !== 'all' && period === 'week') {
      return {
        metric,
        breakdownKey,
        seriesName: seriesLabelForMetric(metric, breakdownKey),
        points: await fetchFunnelSurfaceSeries(productId, metric, breakdownKey, startDate, endDate),
      };
    }
    if (metric.key === 'total_revenue' && breakdownKey !== 'all') {
      return {
        metric,
        breakdownKey,
        seriesName: seriesLabelForMetric(metric, breakdownKey),
        points: await fetchRevenueBreakdownSeries(productId, period, startDate, endDate, breakdownKey),
      };
    }
    return fetchSection0Series(productId, metric, period, startDate, endDate);
  }

  async function fetchSection0SeriesSet(productId, metric, period, startDate, endDate) {
    const base = await fetchSection0Series(productId, metric, period, startDate, endDate);
    if (state.section0.splitMetricKey !== metric.key || !canSplitMetric(metric, period)) return [base];
    const breakdowns = splitOptionsForMetric(metric, period);
    const extra = await Promise.all(
      breakdowns.map(opt => fetchSection0BreakdownSeries(productId, metric, period, startDate, endDate, opt.key))
    );
    return [base, ...extra];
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

  async function shadowAvailableMonths(productIds, metric) {
    const sh = metric.shadow;
    if (!sh) return [];
    const panel = sh.panel === 'revenue+addon' ? 'revenue' : sh.panel;
    const attr  = sh.attr ?? '';
    const attrs = panel === 'funnel' && attr === 'last-touch surface'
      ? ['last-touch surface', 'event surface']
      : [attr];
    const sets = await Promise.all(
      productIds.flatMap(pid => attrs.map(a => fetchShadowAll(pid, panel, 'month', a)))
    );
    const dates = new Set();
    for (const rows of sets) for (const r of rows) dates.add(r.date);
    return [...dates].sort();
  }

  async function shadowAvailableDates(productIds, metric) {
    const sh = metric.shadow;
    if (!sh) return [];
    const panel = sh.panel === 'revenue+addon' ? 'revenue' : sh.panel;
    const attr  = sh.attr ?? '';
    const sets = await Promise.all(
      productIds.map(pid => fetchShadowAll(pid, panel, 'day', attr))
    );
    const dates = new Set();
    for (const rows of sets) for (const r of rows) dates.add(r.date);
    return [...dates].sort();
  }

  async function shadowAvailableFunnelDates(productIds) {
    const attrs = ['last-touch surface', 'event surface'];
    const sets = await Promise.all(
      productIds.flatMap(pid => attrs.map(attr => fetchShadowAll(pid, 'funnel', 'day', attr)))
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
    wishlist_adds:       '#38bdf8',  // sky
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

  function eventFormDefaults(productId) {
    const editingId = state.section0.editingEventId;
    const editing = editingId ? (state.eventsByProduct[productId] || []).find(ev => Number(ev.id) === Number(editingId)) : null;
    const fallbackEnd = state.section0.rangeEnd || new Date().toISOString().slice(0, 10);
    const fallbackStart = state.section0.rangeStart ? addDaysIso(state.section0.rangeStart, -6) : fallbackEnd;
    return editing || {
      title: '',
      event_type: 'promotion',
      start_date: fallbackStart,
      end_date: fallbackEnd,
      note: '',
      color: '',
    };
  }

  function isoMs(dateStr) {
    return new Date(String(dateStr).slice(0, 10) + 'T12:00:00').getTime();
  }

  function weekWindowForPoint(point) {
    const end = String(point.date || point.x || '').slice(0, 10);
    return { start: addDaysIso(end, -6), end };
  }

  function pointOverlapsEvent(point, ev) {
    const w = weekWindowForPoint(point);
    return rangesOverlap(w.start, w.end, String(ev.start_date).slice(0, 10), String(ev.end_date).slice(0, 10));
  }

  function avgNumeric(values) {
    const nums = values.filter(v => v != null && Number.isFinite(Number(v))).map(Number);
    if (!nums.length) return null;
    return nums.reduce((sum, v) => sum + v, 0) / nums.length;
  }

  function pctChange(eventAvg, baselineAvg) {
    if (eventAvg == null || baselineAvg == null || !Number.isFinite(baselineAvg) || baselineAvg === 0) return null;
    return (eventAvg / baselineAvg - 1) * 100;
  }

  function fmtImpactPct(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    const sign = v > 0 ? '+' : '';
    return `${sign}${Math.round(v)}%`;
  }

  function impactCellClass(v) {
    if (v == null || !Number.isFinite(v)) return 'text-gray-500';
    if (v >= 15) return 'text-emerald-300 font-semibold';
    if (v <= -15) return 'text-red-300 font-semibold';
    if (Math.abs(v) >= 8) return 'text-yellow-200';
    return 'text-gray-400';
  }

  function impactMainAndVerdict(changes) {
    const labels = {
      reach: '曝光',
      clicks: '点击',
      conversions: '转化',
      total_revenue: '收入',
    };
    const entries = Object.entries(changes).filter(([, v]) => v != null && Number.isFinite(v));
    if (!entries.length) return { main: '数据不足', verdict: '基准不足' };
    const maxAbs = entries.reduce((best, cur) => Math.abs(cur[1]) > Math.abs(best[1]) ? cur : best, entries[0]);
    const [key, value] = maxAbs;
    const reach = changes.reach;
    const conversions = changes.conversions;
    const revenue = changes.total_revenue;

    if (Math.abs(value) < 10) return { main: '无明显变化', verdict: '影响较弱' };
    if (revenue != null && revenue <= -15) return { main: '收入下降', verdict: '可能负向影响' };
    if (revenue != null && revenue >= 15 && conversions != null && conversions >= 8) {
      return { main: '收入提升', verdict: '明显有效' };
    }
    if (reach != null && reach >= 20 && (revenue == null || revenue < 5)) {
      return { main: '曝光提升', verdict: '带来流量但没转收入' };
    }
    if (value > 0) return { main: `${labels[key] || '指标'}提升`, verdict: `${labels[key] || '指标'}变化明显` };
    return { main: `${labels[key] || '指标'}下降`, verdict: '需要关注' };
  }

  function renderEventImpactShell0(productId) {
    return `<div class="mt-3 pt-3 border-t border-gray-800">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div>
          <div class="text-xs font-semibold text-gray-200">事件影响分析</div>
          <div class="text-[11px] text-gray-500">基准：事件开始前 4 周，已排除其他事件覆盖周；变化值表示事件期间相对正常基准的差异。</div>
        </div>
      </div>
      <div id="compare-0-event-impact" class="overflow-x-auto text-xs text-gray-400">
        <div class="py-2 text-gray-500">等待图表数据加载…</div>
      </div>
    </div>`;
  }

  async function computeEventImpactRows0(productId, period) {
    if (period !== 'week') return [];
    const events = visibleEventsForProduct(productId);
    if (!events.length) return [];

    const metricKeys = ['reach', 'clicks', 'conversions', 'total_revenue'];
    const wideStart = addDaysIso(events.reduce((min, ev) => String(ev.start_date) < min ? String(ev.start_date) : min, String(events[0].start_date)), -35);
    const wideEnd = events.reduce((max, ev) => String(ev.end_date) > max ? String(ev.end_date) : max, String(events[0].end_date));
    const seriesByMetric = {};
    await Promise.all(metricKeys.map(async key => {
      const metric = METRIC_BY_KEY[key];
      seriesByMetric[key] = metric
        ? (await fetchSection0Series(productId, metric, 'week', wideStart, wideEnd)).points
        : [];
    }));

    return events.map(ev => {
      const changes = {};
      const samples = {};
      for (const key of metricKeys) {
        const points = seriesByMetric[key] || [];
        const eventPoints = points.filter(p => pointOverlapsEvent(p, ev));
        const baselineStart = addDaysIso(String(ev.start_date).slice(0, 10), -28);
        const baselinePoints = points.filter(p => {
          const w = weekWindowForPoint(p);
          if (w.end >= String(ev.start_date).slice(0, 10)) return false;
          if (w.end < baselineStart) return false;
          return !events.some(other => Number(other.id) !== Number(ev.id) && pointOverlapsEvent(p, other));
        });
        const eventAvg = avgNumeric(eventPoints.map(p => p.y));
        const baselineAvg = avgNumeric(baselinePoints.map(p => p.y));
        changes[key] = pctChange(eventAvg, baselineAvg);
        samples[key] = { event: eventPoints.length, baseline: baselinePoints.length };
      }
      const summary = impactMainAndVerdict(changes);
      return { event: ev, changes, samples, ...summary };
    });
  }

  function renderEventImpactRows0(rows) {
    const host = document.getElementById('compare-0-event-impact');
    if (!host) return;
    if (!rows.length) {
      host.innerHTML = '<div class="py-2 text-gray-500">Pixel Dungeon 当前没有可分析的可见事件。</div>';
      return;
    }
    host.innerHTML = `<table class="min-w-full text-left border-collapse">
      <thead class="text-[11px] text-gray-500 border-b border-gray-800">
        <tr>
          <th class="py-1.5 pr-3 font-medium">事件</th>
          <th class="py-1.5 pr-3 font-medium">主要影响</th>
          <th class="py-1.5 pr-3 font-medium text-right">曝光</th>
          <th class="py-1.5 pr-3 font-medium text-right">点击</th>
          <th class="py-1.5 pr-3 font-medium text-right">转化</th>
          <th class="py-1.5 pr-3 font-medium text-right">收入</th>
          <th class="py-1.5 pr-3 font-medium">判断</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(row => {
          const ev = row.event;
          const c = row.changes;
          const date = `${escapeHtml(String(ev.start_date).slice(5))} → ${escapeHtml(String(ev.end_date).slice(5))}`;
          const cell = key => `<td class="py-1.5 pr-3 text-right ${impactCellClass(c[key])}">${fmtImpactPct(c[key])}</td>`;
          return `<tr class="border-b border-gray-900/80 hover:bg-gray-800/35">
            <td class="py-1.5 pr-3 whitespace-nowrap">
              <span class="inline-block h-2.5 w-2.5 rounded-sm mr-1" style="background:${eventColor(ev)}"></span>
              <span class="text-gray-200">${escapeHtml(ev.title)}</span>
              <span class="text-[11px] text-gray-500 ml-1">${date}</span>
            </td>
            <td class="py-1.5 pr-3 whitespace-nowrap text-gray-200">${escapeHtml(row.main)}</td>
            ${cell('reach')}
            ${cell('clicks')}
            ${cell('conversions')}
            ${cell('total_revenue')}
            <td class="py-1.5 pr-3 whitespace-nowrap text-gray-300">${escapeHtml(row.verdict)}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>`;
  }

  async function renderEventImpactAnalysis0(productId, period) {
    const host = document.getElementById('compare-0-event-impact');
    if (!host) return;
    if (period !== 'week') {
      host.innerHTML = '<div class="py-2 text-gray-500">事件影响分析暂时使用周数据，请切换到按周查看。</div>';
      return;
    }
    host.innerHTML = '<div class="py-2 text-gray-500">正在计算事件影响…</div>';
    try {
      const rows = await computeEventImpactRows0(productId, period);
      renderEventImpactRows0(rows);
    } catch (err) {
      console.warn('[section0] event impact analysis failed:', err);
      host.innerHTML = `<div class="py-2 text-red-300">事件影响分析失败: ${escapeHtml(err && err.message ? err.message : String(err))}</div>`;
    }
  }

  async function fetchYoutubeVideos0(productId) {
    if (!productId) {
      state.section0.youtubeVideos = [];
      return [];
    }
    const params = new URLSearchParams({ productId });
    const res = await fetch(`${API}/youtube/videos?${params}`).then(r => r.json());
    state.section0.youtubeVideos = res && res.ok && Array.isArray(res.data) ? res.data : [];
    return state.section0.youtubeVideos;
  }

  function fmtPlainNumber(v) {
    if (v == null || v === '' || Number.isNaN(Number(v))) return '—';
    const n = Number(v);
    if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return Math.round(n).toLocaleString();
  }

  function fmtPercentValue(v) {
    if (v == null || v === '' || Number.isNaN(Number(v))) return '—';
    const n = Number(v);
    return `${n.toFixed(n % 1 === 0 ? 0 : 1)}%`;
  }

  function fmtDurationSec(v) {
    if (v == null || v === '' || Number.isNaN(Number(v))) return '—';
    const n = Math.round(Number(v));
    const m = Math.floor(n / 60);
    const s = String(n % 60).padStart(2, '0');
    return m ? `${m}:${s}` : `${n}s`;
  }

  function videoWeekEnd(publishedAt, availableWeeks) {
    const d = String(publishedAt).slice(0, 10);
    return (availableWeeks || []).find(w => {
      const start = weekStartFromEnd(w);
      return d >= start && d <= w;
    }) || d;
  }

  async function computeYoutubeImpactRows0(productId) {
    const videos = state.section0.youtubeVideos || [];
    if (!videos.length) return [];
    const metricKeys = ['reach', 'clicks', 'conversions', 'total_revenue'];
    const minDate = videos.reduce((min, v) => String(v.published_at) < min ? String(v.published_at) : min, String(videos[0].published_at));
    const maxDate = videos.reduce((max, v) => String(v.published_at) > max ? String(v.published_at) : max, String(videos[0].published_at));
    const wideStart = addDaysIso(minDate, -35);
    const wideEnd = addDaysIso(maxDate, 14);
    const seriesByMetric = {};
    await Promise.all(metricKeys.map(async key => {
      const metric = METRIC_BY_KEY[key];
      seriesByMetric[key] = metric
        ? (await fetchSection0Series(productId, metric, 'week', wideStart, wideEnd)).points
        : [];
    }));
    return videos.map(video => {
      const weekEnd = videoWeekEnd(video.published_at, state.availableWeeks0);
      const changes = {};
      for (const key of metricKeys) {
        const points = seriesByMetric[key] || [];
        const eventPoints = points.filter(p => p.x === weekEnd);
        const baselineStart = addDaysIso(String(video.published_at).slice(0, 10), -28);
        const baselinePoints = points.filter(p => {
          const w = weekWindowForPoint(p);
          if (w.end >= String(video.published_at).slice(0, 10)) return false;
          if (w.end < baselineStart) return false;
          return true;
        });
        changes[key] = pctChange(avgNumeric(eventPoints.map(p => p.y)), avgNumeric(baselinePoints.map(p => p.y)));
      }
      const summary = impactMainAndVerdict(changes);
      return { video, weekEnd, changes, ...summary };
    });
  }

  function renderYoutubePanel0(productId) {
    return `<div class="mt-3 pt-3 border-t border-gray-800">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div>
          <div class="text-xs font-semibold text-gray-200">YouTube 视频数据 <span class="text-[11px] text-blue-300">手动录入版</span></div>
          <div class="text-[11px] text-gray-500">先记录视频发布时间和核心数据，用于和产品周数据一起分析。</div>
        </div>
      </div>
      <form id="compare-0-youtube-form" class="grid grid-cols-1 md:grid-cols-12 gap-2 mb-3">
        <input name="title" placeholder="视频标题" class="md:col-span-3 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="url" placeholder="YouTube 链接" class="md:col-span-3 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="published_at" type="date" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <select name="video_type" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
          <option value="promo">宣传片</option>
          <option value="shorts">Shorts</option>
          <option value="update">更新介绍</option>
          <option value="kol">KOL/达人</option>
          <option value="other">其他</option>
        </select>
        <button type="submit" class="md:col-span-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded px-3 py-1.5">添加视频</button>
        <input name="views" type="number" min="0" placeholder="播放量" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="retention_rate" type="number" step="0.1" placeholder="留存率 %" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="avg_view_duration_sec" type="number" step="1" placeholder="平均观看秒数" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="likes" type="number" min="0" placeholder="点赞" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="comments" type="number" min="0" placeholder="评论" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="note" placeholder="备注，可选" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
      </form>
      <div id="compare-0-youtube-analysis" class="overflow-x-auto text-xs text-gray-400">
        <div class="py-2 text-gray-500">等待视频数据加载…</div>
      </div>
    </div>`;
  }

  function renderYoutubeRows0(rows) {
    const host = document.getElementById('compare-0-youtube-analysis');
    if (!host) return;
    if (!rows.length) {
      host.innerHTML = '<div class="py-2 text-gray-500">当前产品还没有 YouTube 视频记录。</div>';
      return;
    }
    host.innerHTML = `<table class="min-w-full text-left border-collapse">
      <thead class="text-[11px] text-gray-500 border-b border-gray-800">
        <tr>
          <th class="py-1.5 pr-3 font-medium">视频</th>
          <th class="py-1.5 pr-3 font-medium">发布时间</th>
          <th class="py-1.5 pr-3 font-medium text-right">播放量</th>
          <th class="py-1.5 pr-3 font-medium text-right">留存率</th>
          <th class="py-1.5 pr-3 font-medium text-right">均观</th>
          <th class="py-1.5 pr-3 font-medium text-right">曝光</th>
          <th class="py-1.5 pr-3 font-medium text-right">点击</th>
          <th class="py-1.5 pr-3 font-medium text-right">转化</th>
          <th class="py-1.5 pr-3 font-medium text-right">收入</th>
          <th class="py-1.5 pr-3 font-medium">判断</th>
          <th class="py-1.5 pr-3 font-medium"></th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(row => {
          const v = row.video;
          const c = row.changes;
          const title = v.url
            ? `<a class="text-blue-300 hover:text-blue-200" href="${escapeHtml(v.url)}" target="_blank" rel="noreferrer">${escapeHtml(v.title)}</a>`
            : `<span class="text-gray-200">${escapeHtml(v.title)}</span>`;
          const cell = key => `<td class="py-1.5 pr-3 text-right ${impactCellClass(c[key])}">${fmtImpactPct(c[key])}</td>`;
          return `<tr class="border-b border-gray-900/80 hover:bg-gray-800/35">
            <td class="py-1.5 pr-3 min-w-[180px]">${title}<div class="text-[11px] text-gray-500">${escapeHtml(v.video_type || 'promo')}</div></td>
            <td class="py-1.5 pr-3 whitespace-nowrap">${escapeHtml(v.published_at)}<div class="text-[11px] text-gray-500">产品周 ${escapeHtml(row.weekEnd)}</div></td>
            <td class="py-1.5 pr-3 text-right">${fmtPlainNumber(v.views)}</td>
            <td class="py-1.5 pr-3 text-right">${fmtPercentValue(v.retention_rate)}</td>
            <td class="py-1.5 pr-3 text-right">${fmtDurationSec(v.avg_view_duration_sec)}</td>
            ${cell('reach')}
            ${cell('clicks')}
            ${cell('conversions')}
            ${cell('total_revenue')}
            <td class="py-1.5 pr-3 whitespace-nowrap text-gray-300">${escapeHtml(row.verdict)}</td>
            <td class="py-1.5 pr-3 text-right"><button type="button" class="compare-0-youtube-delete text-[11px] text-red-300 hover:text-red-200" data-id="${v.id}">删除</button></td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>`;
    host.querySelectorAll('.compare-0-youtube-delete').forEach(el => {
      el.addEventListener('click', () => deleteYoutubeVideo0(Number(el.getAttribute('data-id'))));
    });
  }

  async function renderYoutubeAnalysis0(productId, period) {
    const host = document.getElementById('compare-0-youtube-analysis');
    if (!host) return;
    if (period !== 'week') {
      host.innerHTML = '<div class="py-2 text-gray-500">YouTube 影响分析暂时使用周数据，请切换到按周查看。</div>';
      return;
    }
    host.innerHTML = '<div class="py-2 text-gray-500">正在计算 YouTube 视频影响…</div>';
    try {
      const rows = await computeYoutubeImpactRows0(productId);
      renderYoutubeRows0(rows);
    } catch (err) {
      console.warn('[section0] youtube analysis failed:', err);
      host.innerHTML = `<div class="py-2 text-red-300">YouTube 分析失败: ${escapeHtml(err && err.message ? err.message : String(err))}</div>`;
    }
  }

  async function saveYoutubeVideo0(formEl) {
    const productId = state.section0.productId;
    const formData = new FormData(formEl);
    const payload = {
      product_id: productId,
      title: String(formData.get('title') || '').trim(),
      url: String(formData.get('url') || '').trim(),
      published_at: String(formData.get('published_at') || ''),
      metric_date: String(formData.get('published_at') || ''),
      video_type: String(formData.get('video_type') || 'promo'),
      views: String(formData.get('views') || ''),
      retention_rate: String(formData.get('retention_rate') || ''),
      avg_view_duration_sec: String(formData.get('avg_view_duration_sec') || ''),
      likes: String(formData.get('likes') || ''),
      comments: String(formData.get('comments') || ''),
      note: String(formData.get('note') || '').trim(),
    };
    if (!payload.title || !payload.published_at) {
      alert('请填写视频标题和发布时间。');
      return;
    }
    const res = await fetch(`${API}/youtube/videos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(r => r.json());
    if (!res.ok) {
      alert(res.error || '视频保存失败');
      return;
    }
    formEl.reset();
    await fetchYoutubeVideos0(productId);
    renderYoutubeAnalysis0(productId, state.section0.granularity === 'week' ? 'week' : state.section0.granularity);
  }

  async function deleteYoutubeVideo0(id) {
    if (!window.confirm('删除这条 YouTube 视频记录？')) return;
    const res = await fetch(`${API}/youtube/videos/${id}`, { method: 'DELETE' }).then(r => r.json());
    if (!res.ok) {
      alert(res.error || '删除失败');
      return;
    }
    await fetchYoutubeVideos0(state.section0.productId);
    renderYoutubeAnalysis0(state.section0.productId, state.section0.granularity === 'week' ? 'week' : state.section0.granularity);
  }

  function renderEventPanel0(productId) {
    const events = state.eventsByProduct[productId] || [];
    const form = eventFormDefaults(productId);
    const isEditing = !!state.section0.editingEventId;
    const typeOptions = Object.entries(EVENT_TYPE_META).map(([value, meta]) =>
      `<option value="${value}" ${form.event_type === value ? 'selected' : ''}>${meta.label}</option>`
    ).join('');
    const hasCheckedEvents = events.some(ev => !state.section0.hiddenEventIds.has(Number(ev.id)));
    const eventActions = [
      isEditing ? '<button type="button" id="compare-0-event-cancel" class="text-xs text-gray-400 hover:text-gray-200">取消编辑</button>' : '',
      events.length ? `<button type="button" id="compare-0-event-toggle-all" class="text-xs text-gray-300 hover:text-gray-100">${hasCheckedEvents ? '取消勾选' : '全部勾选'}</button>` : '',
      events.length ? '<button type="button" id="compare-0-event-delete-all" class="text-xs text-red-300 hover:text-red-200">删除全部</button>' : '',
    ].filter(Boolean).join('');
    const eventRows = events.length ? events.map(ev => {
      const color = eventColor(ev);
      const checked = state.section0.hiddenEventIds.has(Number(ev.id)) ? '' : 'checked';
      const note = ev.note ? `<div class="text-[11px] text-gray-500 mt-0.5 truncate">${escapeHtml(ev.note)}</div>` : '';
      return `<div class="flex items-start gap-2 rounded border border-gray-800 bg-gray-950/40 px-2 py-1.5">
        <input type="checkbox" class="compare-0-event-visible mt-1 accent-blue-500" data-id="${ev.id}" ${checked}>
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-1">
            <span class="inline-block h-2.5 w-2.5 rounded-sm" style="background:${color}"></span>
            <span class="text-xs text-gray-200 font-medium truncate">${escapeHtml(ev.title)}</span>
            <span class="text-[11px] text-gray-500">${escapeHtml(eventTypeLabel(ev.event_type))}</span>
          </div>
          <div class="text-[11px] text-gray-400">${escapeHtml(ev.start_date)} → ${escapeHtml(ev.end_date)}</div>
          ${note}
        </div>
        <button type="button" class="compare-0-event-edit text-[11px] text-blue-300 hover:text-blue-200" data-id="${ev.id}">编辑</button>
        <button type="button" class="compare-0-event-delete text-[11px] text-red-300 hover:text-red-200" data-id="${ev.id}">删除</button>
      </div>`;
    }).join('') : '<div class="text-xs text-gray-500 py-2">当前产品还没有事件标注。</div>';

    return `<div class="mt-3 pt-3 border-t border-gray-800">
      <div class="flex items-center justify-between gap-3 mb-2">
        <div>
          <div class="text-xs font-semibold text-gray-200">事件标注</div>
          <div class="text-[11px] text-gray-500">${isReadonlySnapshot() ? '稳定链接中会保存在当前浏览器。' : '勾选后会在图表中显示对应时间段。'}</div>
        </div>
        ${eventActions ? `<div class="flex items-center gap-3">${eventActions}</div>` : ''}
      </div>
      <form id="compare-0-event-form" class="grid grid-cols-1 md:grid-cols-12 gap-2 mb-3">
        <input name="title" value="${escapeHtml(form.title || '')}" placeholder="事件名称，如 5月促销"
          class="md:col-span-3 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <select name="event_type" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
          ${typeOptions}
        </select>
        <input name="start_date" type="date" value="${escapeHtml(form.start_date || '')}"
          class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="end_date" type="date" value="${escapeHtml(form.end_date || '')}"
          class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <input name="color" type="color" value="${escapeHtml(form.color || eventColor(form))}"
          class="md:col-span-1 h-8 bg-gray-800 border border-gray-700 rounded px-1">
        <button type="submit"
          class="md:col-span-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded px-3 py-1.5">
          ${isEditing ? '保存事件' : '添加事件'}
        </button>
        <input name="note" value="${escapeHtml(form.note || '')}" placeholder="说明，可选"
          class="md:col-span-12 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
      </form>
      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">${eventRows}</div>
      ${renderEventImpactShell0(productId)}
    </div>`;
  }

  async function saveEvent0(formEl) {
    const productId = state.section0.productId;
    const formData = new FormData(formEl);
    const payload = {
      product_id: productId,
      title: String(formData.get('title') || '').trim(),
      event_type: String(formData.get('event_type') || 'other'),
      start_date: String(formData.get('start_date') || ''),
      end_date: String(formData.get('end_date') || ''),
      color: String(formData.get('color') || ''),
      note: String(formData.get('note') || '').trim(),
    };
    if (!payload.title || !payload.start_date || !payload.end_date) {
      alert('请填写事件名称、开始日期和结束日期。');
      return;
    }
    const editingId = state.section0.editingEventId;
    if (isReadonlySnapshot() || Number(editingId) < 0) {
      state.eventsByProduct[productId] = upsertLocalEvent(productId, payload, editingId);
      state.section0.editingEventId = null;
      renderControls0();
      renderCharts0();
      return;
    }
    const res = await fetch(editingId ? `${API}/events/${editingId}` : `${API}/events`, {
      method: editingId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(r => r.json());
    if (!res.ok) {
      if (isReadonlyMutationError(res)) {
        state.eventsByProduct[productId] = upsertLocalEvent(productId, payload, editingId);
        state.section0.editingEventId = null;
        renderControls0();
        renderCharts0();
        return;
      }
      alert(res.error || '事件保存失败');
      return;
    }
    state.section0.editingEventId = null;
    await fetchProductEvents(productId, true);
    renderControls0();
    renderCharts0();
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
    if (state.section0.splitMetricKey && !state.section0.selectedMetricKeys.includes(state.section0.splitMetricKey)) {
      state.section0.splitMetricKey = null;
    }

    const applicable = METRICS.filter(m => m.applies.includes(productType));
    const grouped = {
      funnel: applicable.filter(m => m.group === 'funnel'),
      lifecycle: applicable.filter(m => m.group === 'lifecycle'),
    };
    const period = state.section0.granularity === 'month' ? 'month'
                 : state.section0.granularity === 'day' ? 'day'
                 : 'week';
    const metricControl = m => {
      const selected = state.section0.selectedMetricKeys.includes(m.key);
      const canSplit = selected && canSplitMetric(m, period);
      const splitActive = state.section0.splitMetricKey === m.key && canSplit;
      const splitNames = splitOptionsForMetric(m, period).map(opt => opt.label).join(' / ');
      const splitButton = selected && breakdownOptionsForMetric(m, period).length > 1
        ? `<div class="flex items-center gap-1 mt-1 pl-5">
            <button type="button"
              class="compare-0-split text-[11px] rounded px-2 py-0.5 ${canSplit ? (splitActive ? 'bg-blue-600 text-white' : 'bg-gray-900 text-gray-400 hover:text-gray-100 hover:bg-gray-700') : 'bg-gray-900 text-gray-600 cursor-not-allowed'}"
              data-key="${m.key}" ${canSplit ? '' : 'disabled'}>
              ${splitActive ? '已拆分' : '拆分'}
            </button>
            ${splitActive ? `<span class="text-[11px] text-gray-500">总和 + ${escapeHtml(splitNames)}</span>` : ''}
          </div>`
        : '';
      return `<div class="rounded bg-gray-800/70 px-2 py-1">
        <label class="inline-flex items-center gap-1 text-xs cursor-pointer">
          <input type="checkbox" class="compare-0-metric" data-key="${m.key}" ${selected ? 'checked' : ''} />
          <span class="${metricLabelClass(m)}">${escapeHtml(m.label)}</span>
        </label>
        ${splitButton}
      </div>`;
    };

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
        <div class="flex flex-wrap gap-1">${grouped.funnel.map(metricControl).join('')}</div>
      </div>
      <div class="mb-3">
        <div class="text-xs text-gray-500 mb-1">lifecycle · 活跃留存变现</div>
        <div class="flex flex-wrap gap-1">${grouped.lifecycle.map(metricControl).join('')}</div>
      </div>
      ${renderRangeRow(
        'compare-0',
        period === 'day' ? state.availableDates0 : state.availableWeeks0,
        state.section0.rangeStart,
        state.section0.rangeEnd,
        period === 'day' ? 'day' : 'week'
      )}
      ${renderEventPanel0(productId)}
    `;

    host.querySelector('#compare-0-product').addEventListener('change', e => {
      state.section0.productId = e.target.value;
      // Reset range so it re-derives from the new product's available weeks
      state.section0.rangeStart = null;
      state.section0.rangeEnd = null;
      state.section0.hiddenEventIds = new Set();
      state.section0.editingEventId = null;
      state.section0.splitMetricKey = null;
      state.section0.selectedCommentContext = null;
      state.section0.comments = [];
      state.section0.youtubeVideos = [];
      renderControls0();
      renderCharts0();
    });
    host.querySelectorAll('.compare-0-metric').forEach(el => {
      el.addEventListener('change', () => {
        const key = el.getAttribute('data-key');
        const set = new Set(state.section0.selectedMetricKeys);
        if (el.checked) set.add(key); else set.delete(key);
        state.section0.selectedMetricKeys = [...set];
        if (!el.checked && state.section0.splitMetricKey === key) state.section0.splitMetricKey = null;
        if (!el.checked && state.section0.selectedCommentContext?.metric_key === key) state.section0.selectedCommentContext = null;
        renderControls0();
        renderCharts0();
      });
    });
    host.querySelectorAll('.compare-0-split').forEach(el => {
      el.addEventListener('click', () => {
        if (el.disabled) return;
        const key = el.getAttribute('data-key');
        state.section0.splitMetricKey = state.section0.splitMetricKey === key ? null : key;
        renderControls0();
        renderCharts0();
      });
    });
    host.querySelectorAll('.compare-0-gran').forEach(el => {
      el.addEventListener('click', () => {
        const nextGranularity = el.getAttribute('data-gran');
        if (state.section0.granularity !== nextGranularity) {
          state.section0.rangeStart = null;
          state.section0.rangeEnd = null;
        }
        state.section0.granularity = nextGranularity;
        if (state.section0.granularity !== 'week') state.section0.selectedCommentContext = null;
        renderControls0();
        renderCharts0();
      });
    });
    bindRangeRow('compare-0', period === 'day' ? state.availableDates0 : state.availableWeeks0, (start, end) => {
      state.section0.rangeStart = start;
      state.section0.rangeEnd = end;
      renderControls0();
      renderCharts0();
    }, period === 'day' ? 'day' : 'week');
    const eventForm = host.querySelector('#compare-0-event-form');
    if (eventForm) {
      eventForm.addEventListener('submit', e => {
        e.preventDefault();
        saveEvent0(eventForm);
      });
    }
    const youtubeForm = host.querySelector('#compare-0-youtube-form');
    if (youtubeForm) {
      youtubeForm.addEventListener('submit', e => {
        e.preventDefault();
        saveYoutubeVideo0(youtubeForm);
      });
    }
    const cancelEdit = host.querySelector('#compare-0-event-cancel');
    if (cancelEdit) {
      cancelEdit.addEventListener('click', () => {
        state.section0.editingEventId = null;
        renderControls0();
      });
    }
    const toggleAllEvents = host.querySelector('#compare-0-event-toggle-all');
    if (toggleAllEvents) {
      toggleAllEvents.addEventListener('click', () => {
        const productId = state.section0.productId;
        const events = state.eventsByProduct[productId] || [];
        const hasChecked = events.some(ev => !state.section0.hiddenEventIds.has(Number(ev.id)));
        for (const ev of events) {
          const id = Number(ev.id);
          if (hasChecked) state.section0.hiddenEventIds.add(id);
          else state.section0.hiddenEventIds.delete(id);
        }
        renderControls0();
        renderCharts0();
      });
    }
    const deleteAllEvents = host.querySelector('#compare-0-event-delete-all');
    if (deleteAllEvents) {
      deleteAllEvents.addEventListener('click', async () => {
        const productId = state.section0.productId;
        const count = (state.eventsByProduct[productId] || []).length;
        if (!count) return;
        if (!window.confirm(`删除当前产品的全部 ${count} 个事件标注？`)) return;
        if (isReadonlySnapshot()) {
          clearEventsForProduct(productId);
          state.section0.hiddenEventIds = new Set();
          state.section0.editingEventId = null;
          renderControls0();
          renderCharts0();
          return;
        }
        const res = await fetch(`${API}/products/${encodeURIComponent(productId)}/events`, { method: 'DELETE' }).then(r => r.json());
        if (!res.ok) {
          if (isReadonlyMutationError(res)) {
            clearEventsForProduct(productId);
            state.section0.hiddenEventIds = new Set();
            state.section0.editingEventId = null;
            renderControls0();
            renderCharts0();
            return;
          }
          alert(res.error || '删除失败');
          return;
        }
        clearEventsForProduct(productId);
        state.section0.hiddenEventIds = new Set();
        state.section0.editingEventId = null;
        await fetchProductEvents(productId, true);
        renderControls0();
        renderCharts0();
      });
    }
    host.querySelectorAll('.compare-0-event-visible').forEach(el => {
      el.addEventListener('change', () => {
        const id = Number(el.getAttribute('data-id'));
        if (el.checked) state.section0.hiddenEventIds.delete(id);
        else state.section0.hiddenEventIds.add(id);
        renderCharts0();
      });
    });
    host.querySelectorAll('.compare-0-event-edit').forEach(el => {
      el.addEventListener('click', () => {
        state.section0.editingEventId = Number(el.getAttribute('data-id'));
        renderControls0();
      });
    });
    host.querySelectorAll('.compare-0-event-delete').forEach(el => {
      el.addEventListener('click', async () => {
        const id = Number(el.getAttribute('data-id'));
        if (!window.confirm('删除这个事件标注？')) return;
        if (isReadonlySnapshot() || id < 0) {
          deleteLocalEvent(state.section0.productId, id);
          state.section0.hiddenEventIds.delete(id);
          if (state.section0.editingEventId === id) state.section0.editingEventId = null;
          refreshLocalEvents(state.section0.productId);
          renderControls0();
          renderCharts0();
          return;
        }
        const res = await fetch(`${API}/events/${id}`, { method: 'DELETE' }).then(r => r.json());
        if (!res.ok) {
          if (isReadonlyMutationError(res)) {
            deleteLocalEvent(state.section0.productId, id);
            state.section0.hiddenEventIds.delete(id);
            if (state.section0.editingEventId === id) state.section0.editingEventId = null;
            refreshLocalEvents(state.section0.productId);
            renderControls0();
            renderCharts0();
            return;
          }
          alert(res.error || '删除失败');
          return;
        }
        state.section0.hiddenEventIds.delete(id);
        if (state.section0.editingEventId === id) state.section0.editingEventId = null;
        await fetchProductEvents(state.section0.productId, true);
        renderControls0();
        renderCharts0();
      });
    });
  }

  async function renderCharts0() {
    const host = document.getElementById('compare-0-chart');
    const tableHost = document.getElementById('compare-0-table');
    if (!host) return;
    const productId = state.section0.productId;
    if (!productId) { host.innerHTML = ''; if (tableHost) tableHost.innerHTML = ''; return; }
    await fetchProductEvents(productId).catch(err => console.warn('[section0] events fetch failed:', err));

    const period = state.section0.granularity === 'month' ? 'month'
                 : state.section0.granularity === 'day'   ? 'day'
                 : 'week';
    const rangeValues = period === 'day'
      ? (state.availableDates0 = await shadowAvailableFunnelDates([productId]))
      : period === 'month'
      ? (state.availableWeeks0 = await shadowAvailableMonths([productId], METRIC_BY_KEY['active_users']))
      : (state.availableWeeks0 = await shadowAvailableWeeks([productId], METRIC_BY_KEY['active_users']));
    if (!state.section0.rangeStart || !rangeValues.includes(state.section0.rangeStart)
        || !state.section0.rangeEnd || !rangeValues.includes(state.section0.rangeEnd)) {
      const d = defaultRangeFromWeeks(rangeValues, period === 'day' ? 7 : 26);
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

    renderEventImpactAnalysis0(productId, period);
    if (period === 'week') {
      await fetchComments0(productId).catch(err => {
        console.warn('[section0] comments fetch failed:', err);
        state.section0.comments = [];
      });
    } else {
      state.section0.comments = [];
      state.section0.selectedCommentContext = null;
    }

    // Fetch all selected metrics in parallel (cached after first load).
    // The active split metric expands into total + breakdown lines; all other
    // metrics stay single-line so the chart remains readable.
    // Catch any individual-metric error so one bad metric doesn't break the
    // whole render — the failing metric just renders as an empty line.
    let metricsData;
    try {
      const metricSets = await Promise.all(selectedMetrics.map(async m => (
        fetchSection0SeriesSet(productId, m, period, state.section0.rangeStart, state.section0.rangeEnd).catch(err => {
          console.warn(`[section0] fetch failed for ${m.key}:`, err);
          return [{ metric: m, breakdownKey: 'all', seriesName: seriesLabelForMetric(m, 'all'), points: [] }];
        })
      )));
      metricsData = metricSets.flat();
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
    const series = metricsData.map(({ metric, breakdownKey, seriesName, points }) => {
      const byX = new Map(points.map(p => [p.x, p.y]));
      const raws = xs.map(x => byX.has(x) ? byX.get(x) : null);
      const nonNull = raws.filter(v => v != null && Number.isFinite(v));
      const max = nonNull.length ? Math.max(...nonNull.map(Math.abs)) : 0;
      const normed = raws.map(v => (v == null || !max) ? null : (v / max) * 100);
      const data = normed.map((v, i) => ({ value: [xs[i], v], raw: raws[i], date: xs[i] }));
      const color = METRIC_COLORS[metric.key] || '#94a3b8';
      const isBreakdown = seriesName !== metric.label;
      const isSearch = seriesName.endsWith('· Search');
      const isStore = seriesName.endsWith('· Store');
      return {
        name: seriesName,
        metricKey: metric.key,
        breakdownKey: breakdownKey || 'all',
        type: 'line',
        data,
        connectNulls: true,
        smooth: true,
        symbol: 'circle',
        symbolSize: 4,
        itemStyle: { color, opacity: isBreakdown ? 0.85 : 1 },
        lineStyle: {
          color,
          width: isBreakdown ? 2 : 3,
          type: isSearch ? 'dashed' : 'solid',
          opacity: isStore ? 0.85 : 1,
        },
        emphasis: {
          lineStyle: { width: isBreakdown ? 4 : 5 },
          itemStyle: { borderColor: '#ffffff', borderWidth: 2 },
        },
      };
    });
    const xa = buildTimeXAxis(xs, period);
    const markAreas = eventMarkAreas(productId, xa.extent);
    if (markAreas.length && series.length) {
      series[0].markArea = {
        silent: false,
        emphasis: { disabled: true },
        data: markAreas,
      };
    }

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
            const m = (metricsData[s.seriesIndex] && metricsData[s.seriesIndex].metric) || selectedMetrics.find(x => x.label === s.seriesName);
            const raw = s.data && s.data.raw != null ? fmtMetricValue(m, s.data.raw) : '—';
            const pctValue = Array.isArray(s.value) ? s.value[1] : s.value;
            const pct = pctValue != null ? `${Math.round(pctValue)}%` : '—';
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
      grid: { left: 56, right: 24, top: markAreas.length ? 58 : 40, bottom: 36 + (xa.extraGridBottom || 0), containLabel: true },
      xAxis: xa.xAxis,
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
    const canComment = state.section0.granularity === 'week';
    let html = `<table class="w-full text-left text-gray-300">
      <thead><tr class="border-b border-gray-800">
        <th class="py-1 pr-2">日期/周</th>
        ${metricsData.map(d => {
          const color = METRIC_COLORS[d.metric.key] || '#9ca3af';
          return `<th class="py-1 pr-2 whitespace-nowrap" style="color: ${color}">${escapeHtml(d.seriesName || d.metric.label)}</th>`;
        }).join('')}
      </tr></thead><tbody>`;
    for (const x of orderedXs) {
      html += `<tr class="border-b border-gray-900/60">
        <td class="py-1 pr-2 text-gray-500 whitespace-nowrap">${x}</td>
        ${metricsData.map(d => {
          const pt = d.points.find(p => p.x === x);
          const dim = commentDimensionForSeries0(d);
          const count = canComment ? commentCountForMetricCell0(x, d.metric.key, dim.type, dim.value) : 0;
          const selected = state.section0.selectedCommentContext
            && state.section0.selectedCommentContext.week_end === x
            && state.section0.selectedCommentContext.metric_key === d.metric.key
            && state.section0.selectedCommentContext.dimension_type === dim.type
            && state.section0.selectedCommentContext.dimension_value === dim.value;
          const cls = canComment
            ? `compare-0-comment-cell cursor-pointer hover:bg-gray-800/70 ${selected ? 'bg-blue-950/45 ring-1 ring-blue-600/60' : ''}`
            : '';
          const attrs = canComment
            ? `data-week-end="${x}" data-metric-key="${d.metric.key}" data-series-name="${escapeHtml(d.seriesName || d.metric.label)}" data-dimension-type="${dim.type}" data-dimension-value="${dim.value}" data-value="${pt ? Number(pt.y) : ''}"`
            : '';
          const badge = count ? `<span class="ml-1 inline-flex items-center rounded bg-blue-600/80 px-1 text-[10px] text-white">${count}</span>` : '';
          return `<td class="py-1 pr-2 whitespace-nowrap ${cls}" ${attrs}>${pt ? fmtMetricValue(d.metric, pt.y) : '—'}${badge}</td>`;
        }).join('')}
      </tr>`;
    }
    html += '</tbody></table>';
    html += canComment ? renderCommentPanel0() : `<div class="mt-3 rounded border border-gray-800 bg-gray-950/30 p-3 text-xs text-gray-500">
      周数据评论只在“按周”的单产品多指标对比中启用。
    </div>`;
    host.innerHTML = html;

    host.querySelectorAll('.compare-0-comment-cell').forEach(el => {
      el.addEventListener('click', () => {
        const metricKey = el.getAttribute('data-metric-key');
        const weekEnd = el.getAttribute('data-week-end');
        state.section0.selectedCommentContext = {
          product_id: state.section0.productId,
          week_start: weekStartFromEnd(weekEnd),
          week_end: weekEnd,
          metric_key: metricKey,
          dimension_type: el.getAttribute('data-dimension-type') || 'total',
          dimension_value: el.getAttribute('data-dimension-value') || 'all',
          series_name: el.getAttribute('data-series-name') || metricKey,
          data_value: el.getAttribute('data-value') === '' ? null : Number(el.getAttribute('data-value')),
        };
        drawTable0(host, xs, metricsData);
      });
    });
    const form = host.querySelector('#compare-0-comment-form');
    if (form) {
      form.addEventListener('submit', e => {
        e.preventDefault();
        saveComment0(form);
      });
      form.querySelector('select[name="dimension"]')?.addEventListener('change', e => {
        const ctx = state.section0.selectedCommentContext;
        if (!ctx) return;
        const [dimension_type, dimension_value] = String(e.target.value || 'total|all').split('|');
        state.section0.selectedCommentContext = { ...ctx, dimension_type, dimension_value };
        drawTable0(host, xs, metricsData);
      });
    }
    host.querySelectorAll('.compare-0-comment-delete').forEach(el => {
      el.addEventListener('click', e => {
        e.stopPropagation();
        deleteComment0(Number(el.getAttribute('data-id')));
      });
    });
    host.querySelectorAll('.compare-0-comment-hover').forEach(el => {
      el.addEventListener('mouseenter', () => {
        highlightCommentOnChart0(
          el.getAttribute('data-metric-key'),
          el.getAttribute('data-week-end'),
          el.getAttribute('data-dimension-type') || 'total',
          el.getAttribute('data-dimension-value') || 'all',
        );
      });
      el.addEventListener('mouseleave', clearCommentHighlight0);
    });
  }

  // ── Section A: cross-product, same-dimension ────────────────────────────────

  const COMMENT_PROBLEM_LABELS = {
    growth: '增长',
    decline: '下滑',
    anomaly: '异常',
    promotion_effect: '促销影响',
    advertising_effect: '广告影响',
    release_effect: '版本影响',
    other: '其他',
  };

  const COMMENT_DIMENSION_OPTIONS = [
    { type: 'total', value: 'all', label: '总和' },
    { type: 'surface', value: 'Store', label: 'Store' },
    { type: 'surface', value: 'Search', label: 'Search' },
    { type: 'revenue_component', value: 'app', label: 'App 本体' },
    { type: 'revenue_component', value: 'addon', label: 'Add-on' },
    { type: 'custom', value: 'custom', label: '自定义/其他' },
  ];

  function commentContextKey(pid, weekEnd, metricKey, dimensionType = 'total', dimensionValue = 'all') {
    return `${pid}|${weekEnd}|${metricKey}|${dimensionType}|${dimensionValue}`;
  }

  function weekStartFromEnd(weekEnd) {
    return addDaysIso(String(weekEnd).slice(0, 10), -6);
  }

  function commentsForContext(pid, weekEnd, metricKey, dimensionType = 'total', dimensionValue = 'all') {
    return (state.sectionA.comments || []).filter(c =>
      c.product_id === pid &&
      c.week_end === weekEnd &&
      c.metric_key === metricKey &&
      c.dimension_type === dimensionType &&
      c.dimension_value === dimensionValue
    );
  }

  function commentsForContext0(weekEnd, metricKey, dimensionType = 'total', dimensionValue = 'all') {
    const productId = state.section0.productId;
    return (state.section0.comments || []).filter(c =>
      c.product_id === productId &&
      c.week_end === weekEnd &&
      c.metric_key === metricKey &&
      c.dimension_type === dimensionType &&
      c.dimension_value === dimensionValue
    );
  }

  function commentCountForCell(pid, weekEnd, metricKey) {
    return (state.sectionA.comments || []).filter(c =>
      c.product_id === pid && c.week_end === weekEnd && c.metric_key === metricKey
    ).length;
  }

  function commentCountForMetricCell0(weekEnd, metricKey, dimensionType = 'total', dimensionValue = 'all') {
    const productId = state.section0.productId;
    return (state.section0.comments || []).filter(c =>
      c.product_id === productId &&
      c.week_end === weekEnd &&
      c.metric_key === metricKey &&
      c.dimension_type === dimensionType &&
      c.dimension_value === dimensionValue
    ).length;
  }

  function commentDimensionForSeries0(d) {
    const key = d.breakdownKey || 'all';
    if (key === 'Store' || key === 'Search') return { type: 'surface', value: key };
    if (key === 'app') return { type: 'revenue_component', value: 'app' };
    if (key === 'addon') return { type: 'revenue_component', value: 'addon' };
    return { type: 'total', value: 'all' };
  }

  function breakdownKeyFromCommentDimension(dimensionType, dimensionValue) {
    if (dimensionType === 'surface') return dimensionValue;
    if (dimensionType === 'revenue_component') return dimensionValue;
    return 'all';
  }

  function highlightCommentOnChart0(metricKey, weekEnd, dimensionType, dimensionValue) {
    const dom = document.getElementById('compare-0-chart');
    const chart = dom && echarts.getInstanceByDom(dom);
    if (!chart) return;
    const opt = chart.getOption();
    const targetBreakdown = breakdownKeyFromCommentDimension(dimensionType, dimensionValue);
    const series = opt.series || [];
    const seriesIndex = series.findIndex(s => s.metricKey === metricKey && (s.breakdownKey || 'all') === targetBreakdown);
    if (seriesIndex < 0) return;
    const data = series[seriesIndex].data || [];
    const dataIndex = data.findIndex(d => (d && (d.date || (Array.isArray(d.value) ? d.value[0] : null))) === weekEnd);
    if (dataIndex < 0) return;
    const target = series[seriesIndex];
    const style = Array.isArray(target.lineStyle) ? target.lineStyle[0] : (target.lineStyle || {});
    const item = Array.isArray(target.itemStyle) ? target.itemStyle[0] : (target.itemStyle || {});
    const color = style.color || item.color || METRIC_COLORS[metricKey] || '#60a5fa';
    const segment = dataIndex > 0 ? [data[dataIndex - 1], data[dataIndex]] : [data[dataIndex]];
    chart.setOption({
      series: [{
        id: 'comment-hover-segment-0',
        name: '评论对应周',
        type: 'line',
        data: segment,
        smooth: false,
        connectNulls: false,
        showSymbol: true,
        symbol: 'circle',
        symbolSize: 8,
        silent: true,
        z: 50,
        lineStyle: { color, width: 7, type: style.type || 'solid', opacity: 0.95 },
        itemStyle: { color, borderColor: '#ffffff', borderWidth: 2 },
        emphasis: { disabled: true },
      }],
    });
  }

  function clearCommentHighlight0() {
    const dom = document.getElementById('compare-0-chart');
    const chart = dom && echarts.getInstanceByDom(dom);
    if (!chart) return;
    chart.dispatchAction({ type: 'hideTip' });
    chart.setOption({
      series: [{
        id: 'comment-hover-segment-0',
        data: [],
      }],
    });
  }

  function highlightCommentOnChartA(productId, weekEnd) {
    const dom = document.getElementById('compare-a-echarts');
    const chart = dom && echarts.getInstanceByDom(dom);
    if (!chart) return;
    const opt = chart.getOption();
    const series = opt.series || [];
    const seriesIndex = series.findIndex(s => s.productId === productId);
    const xAxis = Array.isArray(opt.xAxis) ? opt.xAxis[0] : opt.xAxis;
    const xData = xAxis?.data || [];
    const dataIndex = xData.findIndex(x => String(x) === String(weekEnd));
    if (seriesIndex < 0 || dataIndex < 0) return;
    const target = series[seriesIndex];
    const style = Array.isArray(target.lineStyle) ? target.lineStyle[0] : (target.lineStyle || {});
    const item = Array.isArray(target.itemStyle) ? target.itemStyle[0] : (target.itemStyle || {});
    const color = style.color || item.color || PRODUCT_COLORS[productId] || '#60a5fa';
    const overlayData = new Array(xData.length).fill(null);
    if (dataIndex > 0) overlayData[dataIndex - 1] = target.data[dataIndex - 1];
    overlayData[dataIndex] = target.data[dataIndex];
    chart.setOption({
      series: [{
        id: 'comment-hover-segment-a',
        name: '评论对应周',
        type: 'line',
        data: overlayData,
        smooth: false,
        connectNulls: false,
        showSymbol: true,
        symbol: 'circle',
        symbolSize: 8,
        silent: true,
        z: 50,
        lineStyle: { color, width: 7, opacity: 0.95 },
        itemStyle: { color, borderColor: '#ffffff', borderWidth: 2 },
        emphasis: { disabled: true },
      }],
    });
  }

  function clearCommentHighlightA() {
    const dom = document.getElementById('compare-a-echarts');
    const chart = dom && echarts.getInstanceByDom(dom);
    if (!chart) return;
    chart.dispatchAction({ type: 'hideTip' });
    chart.setOption({
      series: [{
        id: 'comment-hover-segment-a',
        data: [],
      }],
    });
  }

  async function fetchComments0(productId) {
    if (!productId) {
      state.section0.comments = [];
      return [];
    }
    const params = new URLSearchParams({ productId, limit: '1000' });
    const res = await fetch(`${API}/comments?${params}`).then(r => r.json());
    state.section0.comments = res && res.ok && Array.isArray(res.data) ? res.data : [];
    return state.section0.comments;
  }

  async function fetchCommentsA(productIds, metricKey) {
    if (!productIds.length || !metricKey) {
      state.sectionA.comments = [];
      return [];
    }
    const batches = await Promise.all(productIds.map(async pid => {
      const params = new URLSearchParams({ productId: pid, metricKey, limit: '1000' });
      const res = await fetch(`${API}/comments?${params}`).then(r => r.json());
      return res && res.ok && Array.isArray(res.data) ? res.data : [];
    }));
    state.sectionA.comments = batches.flat();
    return state.sectionA.comments;
  }

  function selectedCommentDimension(ctx) {
    const type = ctx?.dimension_type || 'total';
    const value = ctx?.dimension_value || 'all';
    return COMMENT_DIMENSION_OPTIONS.find(o => o.type === type && o.value === value) || COMMENT_DIMENSION_OPTIONS[0];
  }

  function renderCommentPanel0() {
    const ctx = state.section0.selectedCommentContext;
    if (!ctx) {
      return `<div class="mt-3 rounded border border-gray-800 bg-gray-950/30 p-3 text-xs text-gray-500">
        点击上方表格里的某个自然周指标值，可以给该周数据插入评论。
      </div>`;
    }
    const product = state.products.find(p => p.id === ctx.product_id);
    const metric = METRIC_BY_KEY[ctx.metric_key];
    const dim = selectedCommentDimension(ctx);
    const comments = commentsForContext0(ctx.week_end, ctx.metric_key, dim.type, dim.value);
    const problemOptions = Object.entries(COMMENT_PROBLEM_LABELS)
      .map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
    const dimensionOptions = COMMENT_DIMENSION_OPTIONS
      .map(o => `<option value="${o.type}|${o.value}" ${o.type === dim.type && o.value === dim.value ? 'selected' : ''}>${o.label}</option>`).join('');
    const commentRows = comments.length ? comments.map(c => {
      const author = c.author_name || c.author_email || 'unknown';
      return `<div class="compare-0-comment-hover rounded border border-gray-800 bg-gray-900/60 px-2 py-1.5 hover:border-blue-500/70 hover:bg-blue-950/25"
          data-metric-key="${escapeHtml(c.metric_key)}"
          data-week-end="${escapeHtml(c.week_end)}"
          data-dimension-type="${escapeHtml(c.dimension_type)}"
          data-dimension-value="${escapeHtml(c.dimension_value)}">
        <div class="flex items-center justify-between gap-2">
          <div class="text-[11px] text-gray-500">
            ${escapeHtml(COMMENT_PROBLEM_LABELS[c.problem_type] || c.problem_type)} · ${escapeHtml(author)} · ${escapeHtml(c.created_at || '')}
          </div>
          <button type="button" class="compare-0-comment-delete text-[11px] text-red-300 hover:text-red-200" data-id="${c.id}">删除</button>
        </div>
        <div class="text-xs text-gray-200 mt-1 whitespace-pre-wrap">${escapeHtml(c.comment_text)}</div>
      </div>`;
    }).join('') : '<div class="text-xs text-gray-500 py-2">这个数据点还没有评论。</div>';

    return `<div class="mt-3 rounded border border-gray-800 bg-gray-950/30 p-3">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div>
          <div class="text-xs font-semibold text-gray-200">周数据评论</div>
          <div class="text-[11px] text-gray-500">
            ${escapeHtml(product ? product.name : ctx.product_id)} · ${escapeHtml(ctx.week_start)} → ${escapeHtml(ctx.week_end)}
            · ${escapeHtml(ctx.series_name || (metric ? metric.label : ctx.metric_key))}
            · 当前值 ${escapeHtml(fmtMetricValue(metric || { key: ctx.metric_key }, ctx.data_value))}
          </div>
        </div>
      </div>
      <form id="compare-0-comment-form" class="grid grid-cols-1 md:grid-cols-12 gap-2 mb-3">
        <select name="dimension" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
          ${dimensionOptions}
        </select>
        <select name="problem_type" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
          ${problemOptions}
        </select>
        <input name="comment_text" placeholder="记录这周这个指标变化的原因、问题或判断"
          class="md:col-span-6 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <button type="submit" class="md:col-span-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded px-3 py-1.5">
          添加评论
        </button>
      </form>
      <div class="space-y-2">${commentRows}</div>
    </div>`;
  }

  async function saveComment0(formEl) {
    const ctx = state.section0.selectedCommentContext;
    if (!ctx) return;
    const formData = new FormData(formEl);
    const [dimension_type, dimension_value] = String(formData.get('dimension') || 'total|all').split('|');
    const payload = {
      product_id: ctx.product_id,
      week_start: ctx.week_start,
      week_end: ctx.week_end,
      metric_key: ctx.metric_key,
      dimension_type,
      dimension_value,
      problem_type: String(formData.get('problem_type') || 'other'),
      comment_text: String(formData.get('comment_text') || '').trim(),
      data_value: ctx.data_value,
    };
    if (!payload.comment_text) {
      alert('请填写评论内容。');
      return;
    }
    const res = await fetch(`${API}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(r => r.json());
    if (!res.ok) {
      alert(res.error || '评论保存失败');
      return;
    }
    await renderCharts0();
  }

  async function deleteComment0(id) {
    if (!window.confirm('删除这条评论？')) return;
    const res = await fetch(`${API}/comments/${id}`, { method: 'DELETE' }).then(r => r.json());
    if (!res.ok) {
      alert(res.error || '删除失败');
      return;
    }
    await renderCharts0();
  }

  function renderCommentPanelA() {
    const ctx = state.sectionA.selectedCommentContext;
    if (!ctx) {
      return `<div class="mt-3 rounded border border-gray-800 bg-gray-950/30 p-3 text-xs text-gray-500">
        点击上方表格里的某个产品周数据，可以给该自然周和当前指标插入评论。
      </div>`;
    }
    const product = state.products.find(p => p.id === ctx.product_id);
    const metric = METRIC_BY_KEY[ctx.metric_key];
    const dim = selectedCommentDimension(ctx);
    const comments = commentsForContext(ctx.product_id, ctx.week_end, ctx.metric_key, dim.type, dim.value);
    const problemOptions = Object.entries(COMMENT_PROBLEM_LABELS)
      .map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
    const dimensionOptions = COMMENT_DIMENSION_OPTIONS
      .map(o => `<option value="${o.type}|${o.value}" ${o.type === dim.type && o.value === dim.value ? 'selected' : ''}>${o.label}</option>`).join('');
    const commentRows = comments.length ? comments.map(c => {
      const author = c.author_name || c.author_email || 'unknown';
      return `<div class="compare-a-comment-hover rounded border border-gray-800 bg-gray-900/60 px-2 py-1.5 hover:border-blue-500/70 hover:bg-blue-950/25"
          data-product-id="${escapeHtml(c.product_id)}"
          data-week-end="${escapeHtml(c.week_end)}">
        <div class="flex items-center justify-between gap-2">
          <div class="text-[11px] text-gray-500">
            ${escapeHtml(COMMENT_PROBLEM_LABELS[c.problem_type] || c.problem_type)} · ${escapeHtml(author)} · ${escapeHtml(c.created_at || '')}
          </div>
          <button type="button" class="compare-a-comment-delete text-[11px] text-red-300 hover:text-red-200" data-id="${c.id}">删除</button>
        </div>
        <div class="text-xs text-gray-200 mt-1 whitespace-pre-wrap">${escapeHtml(c.comment_text)}</div>
      </div>`;
    }).join('') : '<div class="text-xs text-gray-500 py-2">这个数据点还没有评论。</div>';

    return `<div class="mt-3 rounded border border-gray-800 bg-gray-950/30 p-3">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div>
          <div class="text-xs font-semibold text-gray-200">周数据评论</div>
          <div class="text-[11px] text-gray-500">
            ${escapeHtml(product ? product.name : ctx.product_id)} · ${escapeHtml(ctx.week_start)} → ${escapeHtml(ctx.week_end)}
            · ${escapeHtml(metric ? metric.label : ctx.metric_key)}
            · 当前值 ${escapeHtml(fmtMetricValue(metric || { key: ctx.metric_key }, ctx.data_value))}
          </div>
        </div>
      </div>
      <form id="compare-a-comment-form" class="grid grid-cols-1 md:grid-cols-12 gap-2 mb-3">
        <select name="dimension" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
          ${dimensionOptions}
        </select>
        <select name="problem_type" class="md:col-span-2 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
          ${problemOptions}
        </select>
        <input name="comment_text" placeholder="记录这周这个指标变化的原因、问题或判断"
          class="md:col-span-6 bg-gray-800 border border-gray-700 text-gray-100 text-xs rounded px-2 py-1.5">
        <button type="submit" class="md:col-span-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded px-3 py-1.5">
          添加评论
        </button>
      </form>
      <div class="space-y-2">${commentRows}</div>
    </div>`;
  }

  async function saveCommentA(formEl) {
    const ctx = state.sectionA.selectedCommentContext;
    if (!ctx) return;
    const formData = new FormData(formEl);
    const [dimension_type, dimension_value] = String(formData.get('dimension') || 'total|all').split('|');
    const payload = {
      product_id: ctx.product_id,
      week_start: ctx.week_start,
      week_end: ctx.week_end,
      metric_key: ctx.metric_key,
      dimension_type,
      dimension_value,
      problem_type: String(formData.get('problem_type') || 'other'),
      comment_text: String(formData.get('comment_text') || '').trim(),
      data_value: ctx.data_value,
    };
    if (!payload.comment_text) {
      alert('请填写评论内容。');
      return;
    }
    const res = await fetch(`${API}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(r => r.json());
    if (!res.ok) {
      alert(res.error || '评论保存失败');
      return;
    }
    await renderChartA();
  }

  async function deleteCommentA(id) {
    if (!window.confirm('删除这条评论？')) return;
    const res = await fetch(`${API}/comments/${id}`, { method: 'DELETE' }).then(r => r.json());
    if (!res.ok) {
      alert(res.error || '删除失败');
      return;
    }
    await renderChartA();
  }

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
        .map(x => `<option class="${metricLabelClass(x)}" value="${x.key}" ${x.key === state.sectionA.metricKey ? 'selected' : ''}>${x.label}</option>`).join('');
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
      ${renderRangeRow(
        'compare-a',
        state.sectionA.granularity === 'day' ? state.availableDatesA : state.availableWeeksA,
        state.sectionA.rangeStart,
        state.sectionA.rangeEnd,
        state.sectionA.granularity === 'day' ? 'day' : 'week'
      )}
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
        if (state.sectionA.granularity !== g) {
          state.sectionA.rangeStart = null;
          state.sectionA.rangeEnd = null;
        }
        state.sectionA.granularity = g;
        renderControlsA();
        renderChartA();
      });
    });
    bindRangeRow('compare-a', state.sectionA.granularity === 'day' ? state.availableDatesA : state.availableWeeksA, (start, end) => {
      state.sectionA.rangeStart = start;
      state.sectionA.rangeEnd = end;
      renderControlsA();
      renderChartA();
    }, state.sectionA.granularity === 'day' ? 'day' : 'week');
  }

  /**
   * Render the date-range control row (preset buttons + From/To dropdowns), styled
   * to match the single-product page so the page feels consistent.
   * `prefix` is the id prefix (compare-a / compare-b) so the two sections coexist.
   */
  function renderRangeRow(prefix, values, currentStart, currentEnd, unit = 'week') {
    if (!values.length) {
      return `<div class="text-xs text-gray-500">范围: 加载中…</div>`;
    }
    const presets = unit === 'day'
      ? [{ v: 1, label: '1D' }, { v: 3, label: '3D' }, { v: 7, label: '7D' }, { v: 'all', label: 'All' }]
      : [
          { v: 4, label: '4W' }, { v: 12, label: '12W' }, { v: 26, label: '26W' },
          { v: 52, label: '52W' }, { v: 'all', label: 'All' },
        ];
    const presetHtml = presets.map(p => {
      const r = applyWeeksPreset(values, p.v);
      const active = currentStart === r.start && currentEnd === r.end;
      const cls = active
        ? 'bg-blue-600 text-white'
        : 'bg-gray-800 text-gray-400 hover:bg-gray-700';
      return `<button data-preset="${p.v}" class="${prefix}-preset px-2 py-0.5 rounded text-xs font-medium ${cls} transition-all">${p.label}</button>`;
    }).join('');
    const optHtml = values.map(s => {
      const monday = addDaysIso(s, -6);
      const fmt = d => {
        const dt = new Date(d + 'T00:00:00');
        return dt.toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
      };
      const label = unit === 'day' ? fmt(s) : `${fmt(monday)} – ${fmt(s)}`;
      return `<option value="${s}">${label}</option>`;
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

  function bindRangeRow(prefix, values, onChange, unit = 'week') {
    document.querySelectorAll(`.${prefix}-preset`).forEach(el => {
      el.addEventListener('click', () => {
        const v = el.getAttribute('data-preset');
        const r = applyWeeksPreset(values, v === 'all' ? 'all' : Number(v));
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
      { v: 'day', label: '日' },
      { v: 'week', label: '周' },
      { v: 'month', label: '月' },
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

    const freshRangeValues = period === 'day'
      ? (FUNNEL_SURFACE_METRICS.has(m.key)
        ? await shadowAvailableFunnelDates(ids)
        : await shadowAvailableDates(ids, m))
      : period === 'month'
      ? await shadowAvailableMonths(ids, m)
      : await shadowAvailableWeeks(ids, m);
    if (period === 'day') state.availableDatesA = freshRangeValues;
    else state.availableWeeksA = freshRangeValues;
    if (!state.sectionA.rangeStart || !state.sectionA.rangeEnd
        || !freshRangeValues.includes(state.sectionA.rangeStart)
        || !freshRangeValues.includes(state.sectionA.rangeEnd)) {
      const def = defaultRangeFromWeeks(freshRangeValues, period === 'day' ? 7 : 26);
      state.sectionA.rangeStart = def.start;
      state.sectionA.rangeEnd = def.end;
    }

    const queryStart = isLaunch ? SHADOW_WIDE_START : state.sectionA.rangeStart;
    const queryEnd   = isLaunch ? SHADOW_WIDE_END : state.sectionA.rangeEnd;

    // Fetch shadow series for each product (parallel, cached after first load).
    const seriesByPid = {};
    await Promise.all(ids.map(async pid => {
      seriesByPid[pid] = await fetchShadowSeries(pid, m, period, queryStart, queryEnd);
    }));
    if (period === 'week' && state.sectionA.timeAlign === 'calendar') {
      await fetchCommentsA(ids, m.key).catch(err => {
        console.warn('[sectionA] comments fetch failed:', err);
        state.sectionA.comments = [];
      });
    } else {
      state.sectionA.comments = [];
      state.sectionA.selectedCommentContext = null;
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
        productId: p.pid,
        type: 'line',
        showSymbol: false,
        smooth: false,
        connectNulls: false,  // gap on missing data, per design decision
        data: xs.map(x => byX.has(x) ? byX.get(x) : null),
        lineStyle: { width: 2 },
        itemStyle: { color: PRODUCT_COLORS[p.pid] || '#94a3b8' },
        emphasis: {
          lineStyle: { width: 5 },
          itemStyle: { borderColor: '#ffffff', borderWidth: 2 },
        },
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
    const canComment = state.sectionA.granularity === 'week' && state.sectionA.timeAlign === 'calendar';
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
          const count = canComment ? commentCountForCell(p.pid, x, metric.key) : 0;
          const selected = state.sectionA.selectedCommentContext
            && state.sectionA.selectedCommentContext.product_id === p.pid
            && state.sectionA.selectedCommentContext.week_end === x
            && state.sectionA.selectedCommentContext.metric_key === metric.key;
          const cls = canComment
            ? `compare-a-comment-cell cursor-pointer hover:bg-gray-800/70 ${selected ? 'bg-blue-950/45 ring-1 ring-blue-600/60' : ''}`
            : '';
          const attrs = canComment
            ? `data-pid="${p.pid}" data-week-end="${x}" data-value="${found ? Number(found.y) : ''}"`
            : '';
          const badge = count ? `<span class="ml-1 inline-flex items-center rounded bg-blue-600/80 px-1 text-[10px] text-white">${count}</span>` : '';
          return `<td class="py-1 pr-2 whitespace-nowrap ${cls}" ${attrs}>${fmtVal(found ? found.y : null)}${badge}</td>`;
        }).join('')}
      </tr>`;
    }
    html += '</tbody></table>';
    html += canComment ? renderCommentPanelA() : `<div class="mt-3 rounded border border-gray-800 bg-gray-950/30 p-3 text-xs text-gray-500">
      周数据评论只在“按周 + 日历对齐”的多产品对比中启用。
    </div>`;
    host.innerHTML = html;

    host.querySelectorAll('.compare-a-comment-cell').forEach(el => {
      el.addEventListener('click', () => {
        const pid = el.getAttribute('data-pid');
        const weekEnd = el.getAttribute('data-week-end');
        state.sectionA.selectedCommentContext = {
          product_id: pid,
          week_start: weekStartFromEnd(weekEnd),
          week_end: weekEnd,
          metric_key: metric.key,
          dimension_type: 'total',
          dimension_value: 'all',
          data_value: el.getAttribute('data-value') === '' ? null : Number(el.getAttribute('data-value')),
        };
        drawTableA(host, productsData, metric);
      });
    });
    const form = host.querySelector('#compare-a-comment-form');
    if (form) {
      form.addEventListener('submit', e => {
        e.preventDefault();
        saveCommentA(form);
      });
      form.querySelector('select[name="dimension"]')?.addEventListener('change', e => {
        const ctx = state.sectionA.selectedCommentContext;
        if (!ctx) return;
        const [dimension_type, dimension_value] = String(e.target.value || 'total|all').split('|');
        state.sectionA.selectedCommentContext = { ...ctx, dimension_type, dimension_value };
        drawTableA(host, productsData, metric);
      });
    }
    host.querySelectorAll('.compare-a-comment-delete').forEach(el => {
      el.addEventListener('click', e => {
        e.stopPropagation();
        deleteCommentA(Number(el.getAttribute('data-id')));
      });
    });
    host.querySelectorAll('.compare-a-comment-hover').forEach(el => {
      el.addEventListener('mouseenter', () => {
        highlightCommentOnChartA(el.getAttribute('data-product-id'), el.getAttribute('data-week-end'));
      });
      el.addEventListener('mouseleave', clearCommentHighlightA);
    });
  }

  // ── Section B: pair-coupling, cross-dimension ───────────────────────────────

  function renderControlsB() {
    const host = document.getElementById('compare-b-controls');
    if (!host) return;

    const metricOpt = (m, applies) =>
      METRICS.filter(x => x.applies.some(a => applies.includes(a)))
        .map(x => `<option class="${metricLabelClass(x)}" value="${x.key}" ${x.key === m ? 'selected' : ''}>${x.label}</option>`).join('');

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
      fetchShadowSeries, fetchShadowAll, shadowAvailableWeeks, shadowAvailableMonths,
      SHADOW_WIDE_START, SHADOW_WIDE_END,
      renderGranularityPill, renderRangeRow, bindRangeRow,
      buildCompareXAxes, fmtMetricValue, escapeHtml,
    },
  };
})();
