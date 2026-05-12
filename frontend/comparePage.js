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
  ];

  /** Stable per-product color so a product looks the same on every chart. */
  const PRODUCT_COLORS = {
    '23963943953294730': '#ef4444', // Lethal Animal — red
    '6743334779111805': '#3b82f6',  // Pixel Dungeon — blue
    '7766928490091147': '#06b6d4',  // Dungeon Free — cyan
    '9937659779651191': '#fb923c',  // Animal Battlegrounds — orange
    '7804019456313851': '#a855f7',  // Horror Free — purple
    '6847023095354894': '#ec4899',  // Horror Simulator — pink
  };

  const API = '/api';

  /**
   * Metric registry. Each metric describes WHERE to read its value from a snapshot
   * at a given granularity, and which product types it's applicable to.
   *
   * day(snapshot)   → returns Array<{date, value}> for that week's daily series
   * week(snapshot)  → returns single number (the weekly KPI for that snapshot's week)
   * month / year    → not implemented in v1 (need backend month-level KPI scrape)
   */
  const METRICS = [
    // ── 第一条线：曝光 → 转化漏斗 ──
    { key: 'reach', label: '曝光 (reach)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      day:   s => mapDaily(s.ts_funnel, 'reach'),
      week:  s => s.reach,  // surface_totals "All" — already deduped on backend
    },
    { key: 'clicks', label: '点击 (clicks)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      day:   s => mapDaily(s.ts_funnel, 'clicks'),
      week:  s => s.clicks,
    },
    { key: 'conversions', label: '转化 (conversions)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'funnel',
      day:   s => mapDaily(s.ts_funnel, 'conversions'),
      week:  s => s.conversions,
    },
    { key: 'new_users', label: '新增用户 (new_users)', group: 'funnel', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      day:   s => mapDaily(s.ts_growth, 'new_users'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_new_users'),
    },
    { key: 'paying_users_iap', label: '付费用户数 · 内购 (IAP 推算)', group: 'funnel',
      applies: ['paid', 'free_iap'],
      panel: 'revenue+addon',  // composite: needs both panels
      day:   s => computePayingUsersDaily(s),
      week:  s => computePayingUsersWeek(s),
    },
    { key: 'paying_users_copies', label: '付费用户数 · 本体购买 (copies)', group: 'funnel',
      applies: ['paid'],
      panel: 'revenue',
      day:   s => mapCopiesSold(s),
      week:  s => kpiNumeric(s.kpis, 'revenue_copies_sold'),
    },

    // ── 第二条线：活跃 → 留存 → 变现 ──
    { key: 'active_users', label: '活跃用户 (DAU/WAU)', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      day:   s => mapDaily(s.ts_active_users, 'value'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_active_users'),
      labelByGranularity: g => g === 'day' ? '日活 DAU' : g === 'week' ? '周活 WAU' : '月活 MAU',
    },
    { key: 'retained_7d', label: '7 日留存', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      day:   s => mapDaily(s.ts_growth, 'retained_7d'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_retained_previous_7_days'),
    },
    { key: 'retained_30d', label: '30 日留存', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      day:   s => mapDaily(s.ts_growth, 'retained_30d'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_retained_previous_30_days'),
    },
    { key: 'resurrected_7d', label: '7 日回流', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      day:   s => mapDaily(s.ts_growth, 'resurrected_7d'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_resurrected_previous_7_days'),
    },
    { key: 'resurrected_30d', label: '30 日回流', group: 'lifecycle', applies: ['paid', 'free_iap', 'free_referral'],
      panel: 'engagement',
      day:   s => mapDaily(s.ts_growth, 'resurrected_30d'),
      week:  s => kpiNumeric(s.kpis, 'engagement_kpi_growth_resurrected_previous_30_days'),
    },
    { key: 'total_revenue', label: '总收入 (USD)', group: 'lifecycle', applies: ['paid', 'free_iap'],
      panel: 'revenue',
      day:   s => mapDaily(s.ts_total_revenue, 'value'),
      week:  s => s.total_revenue,
      isMoney: true,
    },
    { key: 'arppu', label: 'ARPPU', group: 'lifecycle', applies: ['paid', 'free_iap'],
      panel: 'addon_content',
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
    const rev = mapDaily(joinedSnapshot.ts_addon_revenue, 'value');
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
    /** Union of all available snapshot Sundays across selected products (Section A). */
    availableWeeksA: [],
    availableWeeksB: [],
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

  // Cached fetched data: Map<"productId|panel", snapshots[]>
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

    // Always fetch full available history (capped by FETCH_LIMIT_WEEKS via cache).
    // Then filter by the user-picked date range so all selected products are
    // plotted on the SAME calendar window — gap if a product has no data there.
    const fullByPid = {};
    await Promise.all(ids.map(async pid => {
      fullByPid[pid] = await fetchComposite(pid, m);
    }));

    // Recompute the union of available weeks now that the metric (and possibly
    // the products) may have changed; refresh range defaults if missing.
    state.availableWeeksA = unionWeeks(fullByPid);
    if (!state.sectionA.rangeStart || !state.sectionA.rangeEnd
        || !state.availableWeeksA.includes(state.sectionA.rangeStart)
        || !state.availableWeeksA.includes(state.sectionA.rangeEnd)) {
      const def = defaultRangeFromWeeks(state.availableWeeksA);
      state.sectionA.rangeStart = def.start;
      state.sectionA.rangeEnd = def.end;
    }

    const productsData = ids.map(pid => {
      const snapshots = fullByPid[pid];
      // Filter by user-picked range (calendar mode only — launch align uses
      // raw series and replots by week-since-launch index).
      const filtered = state.sectionA.timeAlign === 'calendar'
        ? filterSnapshotsByRange(snapshots, state.sectionA.rangeStart, state.sectionA.rangeEnd)
        : snapshots;
      const series = buildSeries(filtered, m, state.sectionA.granularity);
      const launch = inferLaunchDate(snapshots);  // launch from full history, not filtered
      const aligned = state.sectionA.timeAlign === 'launch'
        ? realignToLaunch(series, launch, state.sectionA.granularity)
        : series;
      const product = state.products.find(p => p.id === pid);
      return { pid, name: product ? product.name : pid, series: aligned };
    });

    // Re-render controls now that availableWeeks may have grown — keeps the
    // From/To dropdowns in sync. We do this via a short-circuit re-render rather
    // than redoing the data fetch.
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
      legend: { textStyle: { color: '#cbd5e1' }, top: 0 },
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

  async function activate({ products }) {
    state.products = products || [];
    if (!state.initialized) {
      state.initialized = true;
    }
    renderControlsA();
    await renderChartA();
    renderControlsB();
    await renderPairsB();
  }

  window.ComparePage = {
    activate,
    // Exposed for unit tests.
    _internals: {
      mapDaily, kpiNumeric, computePayingUsersDaily, computePayingUsersWeek,
      buildSeries, realignToLaunch, shiftSeriesBackward,
      productTypeShort, addDaysIso, filterSnapshotsByRange, unionWeeks,
      defaultRangeFromWeeks, applyWeeksPreset,
      METRICS, METRIC_BY_KEY, PRODUCT_PAIRS, PRODUCT_COLORS,
    },
  };
})();
