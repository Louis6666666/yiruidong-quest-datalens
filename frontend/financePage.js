/**
 * financePage.js — Financial Analysis page (top-level mode peer of 单品 / 对比).
 *
 * Layout: N products × 1 revenue metric, ported from Compare > Section A then
 * specialised for finance workflows (operator spec 2026-05-26):
 *
 *   1. Metric catalog limited to revenue-only fields (净/毛/分量 USD + 件数),
 *      all derived from shadow_timeseries.metrics scalars.
 *   2. Granularity '月颗粒度 (按年)' aggregates DAILY shadow rows into natural
 *      calendar months (YYYY-MM-01 .. last day of month) instead of trusting
 *      shadow's pre-computed `period='month'` rows, which were populated from
 *      rolling 28-day snapshots (not aligned to calendar months).
 *   3. Table cells use whitespace-nowrap; container is x/y scrollable.
 *   4. Table rows show every x-tick the chart shows (no .slice cap); container
 *      has a max-height and vertical scroll.
 *   5. Both横向求和 (per-x across products) AND 纵向求和 (per-product across the
 *      selected time range) are rendered as an extra column + footer row. Both
 *      are unconditional for finance — all metrics here are summable.
 *
 * Uses ComparePage._internals for primitive helpers (range pickers, granularity
 * pill, shadow fetcher, formatters) — the metric catalog and aggregation logic
 * are owned locally to avoid affecting compare-page semantics.
 */

(function () {
  if (typeof window === 'undefined') return;

  const I = () => (window.ComparePage && window.ComparePage._internals) || null;

  // ── Finance-local METRIC catalog ───────────────────────────────────────────
  // Every metric maps to one or two scalar fields in shadow_timeseries.metrics.
  // `derive` is preferred when the metric is computed (e.g., NET = gross -
  // refunds) — it works even for older shadow rows that lack a precomputed
  // scalar. All metrics here are additive across products AND across time, so
  // the table renders both 横向 and 纵向 sums unconditionally.
  const METRICS = [
    { key: 'total_revenue', label: '净收入 (USD)', applies: ['paid', 'free_iap'], isMoney: true,
      derive: m => (m.total_revenue == null) ? null : Number(m.total_revenue) - Number(m.total_refunds || 0) },
    { key: 'gross_revenue', label: '毛收入 (USD)', applies: ['paid', 'free_iap'], isMoney: true,
      field: 'gross_revenue', fallbackField: 'total_revenue' },
    { key: 'app_sales_revenue', label: 'App 售卖 (USD)', applies: ['paid'], isMoney: true,
      field: 'app_sales_revenue' },
    { key: 'addon_revenue', label: 'Add-on 收入 (USD)', applies: ['paid', 'free_iap'], isMoney: true,
      field: 'addon_revenue' },
    { key: 'app_refunds', label: 'App 退款 (USD)', applies: ['paid'], isMoney: true,
      field: 'app_refunds' },
    { key: 'addon_refunds', label: 'Add-on 退款 (USD)', applies: ['paid', 'free_iap'], isMoney: true,
      field: 'addon_refunds' },
    { key: 'total_refunds', label: '总退款 (USD)', applies: ['paid', 'free_iap'], isMoney: true,
      field: 'total_refunds' },
    { key: 'copies_sold', label: 'App 销量 (件)', applies: ['paid'], isMoney: false,
      field: 'copies_sold' },
    { key: 'addon_entitlements', label: 'Add-on 转化 (份)', applies: ['paid', 'free_iap'], isMoney: false,
      field: 'addon_entitlements' },
  ];
  const METRIC_BY_KEY = Object.fromEntries(METRICS.map(m => [m.key, m]));

  // ── Range helpers (free-form date inputs, granularity-aware) ─────────────

  // How many complete natural periods the default range spans (matches the
  // "12周 / 12月" preset).
  const DEFAULT_RANGE_N = 12;

  /** Last day of a YYYY-MM month, e.g., '2024-02' → '2024-02-29'. */
  function lastDayOfMonth(yyyymm) {
    const [y, m] = String(yyyymm).split('-').map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    return `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  }

  /**
   * Convert state's rangeStart/rangeEnd (granularity-native format) into
   * full YYYY-MM-DD bounds suitable for daily-date string comparison.
   * day/week: pass-through; month: 'YYYY-MM' → 'YYYY-MM-01' / 'YYYY-MM-{last}'.
   */
  function normalizedRange(start, end, gran) {
    if (!start || !end) return { startDate: null, endDate: null };
    if (gran === 'month') {
      return { startDate: start + '-01', endDate: lastDayOfMonth(end) };
    }
    return { startDate: start, endDate: end };
  }

  /**
   * Anchor for the END of a default/preset range: the most recent COMPLETE
   * natural period, in granularity-native format. The current in-progress
   * period is excluded so a preset means "the last N complete natural periods"
   * and start/end land on natural boundaries (operator 2026-05-29).
   *   day   → yesterday (today is in progress)
   *   week  → ending-Sunday of the last complete Mon–Sun week
   *   month → previous calendar month (current month is in progress)
   */
  function lastCompleteAnchor(gran) {
    const now = new Date();
    if (gran === 'month') {
      const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    }
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (gran === 'week') {
      const dow = d.getDay();                  // 0=Sun .. 6=Sat
      d.setDate(d.getDate() - (dow === 0 ? 7 : dow));   // back to last completed Sunday
    } else {
      d.setDate(d.getDate() - 1);              // day → yesterday
    }
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /** Shift back N periods in granularity-native format. */
  function shiftBackNPeriods(x, n, gran) {
    if (gran === 'month') {
      const [y, m] = String(x).split('-').map(Number);
      const d = new Date(Date.UTC(y, m - 1 - n, 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    }
    const d = new Date(String(x) + 'T00:00:00');
    d.setDate(d.getDate() - (gran === 'week' ? n * 7 : n));
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /** Resolve a metric value from a shadow row's metrics object. */
  function metricValue(metric, metrics) {
    if (!metrics) return null;
    if (typeof metric.derive === 'function') return metric.derive(metrics);
    const v = metrics[metric.field];
    if (v == null && metric.fallbackField) return metrics[metric.fallbackField];
    return v;
  }

  const state = {
    initialized: false,
    products: [],
    finance: {
      selectedProductIds: new Set(),
      metricKey: 'total_revenue',
      granularity: 'week',          // 'day' | 'week' | 'month'
      timeAlign: 'calendar',         // 'calendar' | 'launch'
      rangeStart: null,
      rangeEnd: null,
    },
  };

  function compatibleProducts(metric) {
    return state.products.filter(p => metric.applies.includes(p.product_type));
  }

  function escapeText(s) {
    const internals = I();
    if (internals && internals.escapeHtml) return internals.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  function fmtValue(metric, v) {
    if (v == null || Number.isNaN(Number(v))) return '—';
    const n = Number(v);
    // All monetary values rounded to integer (operator 2026-05-27).
    if (metric.isMoney) return '$' + Math.round(n).toLocaleString();
    if (Math.abs(n) >= 1000) return Math.round(n).toLocaleString();
    return Math.round(n).toLocaleString();
  }

  // ── Data fetching ──────────────────────────────────────────────────────────

  /**
   * Series fetcher for finance. Behaves differently per granularity:
   *   - day  : daily shadow rows, value resolved per metric (derive/field).
   *   - week : weekly shadow rows (Meta's natural Mon-Sun snapshots).
   *   - month: daily shadow rows aggregated into natural calendar months
   *            (YYYY-MM). Avoids relying on the rolling 28-day shadow.month
   *            rows, which are not calendar-aligned.
   */
  async function fetchFinanceSeries(pid, metric, granularity, startDate, endDate) {
    const internals = I();
    if (!internals) return [];
    const { fetchShadowAll } = internals;

    if (granularity === 'month') {
      const rows = await fetchShadowAll(pid, 'revenue', 'day', '');
      const byMonth = new Map();
      for (const r of rows) {
        if (startDate && r.date < startDate) continue;
        if (endDate && r.date > endDate) continue;
        const v = metricValue(metric, r.metrics);
        if (v == null || Number.isNaN(Number(v))) continue;
        const month = String(r.date).slice(0, 7); // YYYY-MM
        byMonth.set(month, (byMonth.get(month) || 0) + Number(v));
      }
      return [...byMonth.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([month, sum]) => ({ x: month, y: sum, date: month + '-01' }));
    }

    const period = granularity === 'day' ? 'day' : 'week';
    const rows = await fetchShadowAll(pid, 'revenue', period, '');
    return rows
      .filter(r => {
        if (startDate && r.date < startDate) return false;
        if (endDate && r.date > endDate) return false;
        const v = metricValue(metric, r.metrics);
        return v != null && !Number.isNaN(Number(v));
      })
      .map(r => ({ x: r.date, y: Number(metricValue(metric, r.metrics)), date: r.date }));
  }

  // ── Render: controls ───────────────────────────────────────────────────────

  function renderControls() {
    const internals = I();
    if (!internals) return;
    const host = document.getElementById('finance-controls');
    if (!host) return;

    const { productTypeShort, renderGranularityPill, renderRangeRow, bindRangeRow } = internals;
    const m = METRIC_BY_KEY[state.finance.metricKey] || METRIC_BY_KEY.total_revenue;
    state.finance.metricKey = m.key;

    // Render ALL products as checkboxes; disable ones that don't apply to the
    // current metric (so their position in the list doesn't shift when metric
    // changes, and operator can see at a glance which products lack data).
    // selectedProductIds persists across metric switches; the chart filters to
    // applicable products at render-time.
    const eligible = compatibleProducts(m);
    // Auto-select first applicable product if NOTHING is selected yet.
    if (state.finance.selectedProductIds.size === 0 && eligible.length) {
      state.finance.selectedProductIds.add(eligible[0].id);
    }

    const productCheckboxes = state.products.map(p => {
      const applicable = m.applies.includes(p.product_type);
      const checked = applicable && state.finance.selectedProductIds.has(p.id);
      const typeTag = productTypeShort ? productTypeShort(p.product_type) : (p.product_type || '');
      const cls = applicable
        ? 'text-gray-300'
        : 'text-gray-600 opacity-50 cursor-not-allowed';
      return `
        <label class="inline-flex items-center gap-1 mr-3 mb-1 text-xs whitespace-nowrap ${cls}">
          <input type="checkbox" class="finance-product" data-pid="${p.id}"
            ${checked ? 'checked' : ''} ${applicable ? '' : 'disabled'} />
          ${escapeText(p.name || p.id)}
          <span class="text-[10px] text-gray-500">[${escapeText(typeTag)}]</span>
        </label>`;
    }).join('');

    const metricOptions = METRICS
      .map(x => `<option class="metric-additive-label" value="${x.key}" ${x.key === state.finance.metricKey ? 'selected' : ''}>${escapeText(x.label)}</option>`)
      .join('');

    host.innerHTML = `
      <div class="flex items-center gap-3 mb-2 flex-wrap">
        <span class="text-xs text-gray-500">产品 (${state.finance.selectedProductIds.size}):</span>
        <div class="flex-1 min-w-0">${productCheckboxes || '<span class="text-xs text-gray-500">无可用产品</span>'}</div>
      </div>
      <div class="flex items-center gap-3 flex-wrap">
        <label class="text-xs text-gray-500">指标:</label>
        <select id="finance-metric" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">${metricOptions}</select>
        <div class="flex items-center gap-1">
          ${renderGranularityPill('finance-gran', state.finance.granularity)}
        </div>
        <label class="text-xs text-gray-500">时间对齐:</label>
        <select id="finance-align" class="bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1">
          <option value="calendar" ${state.finance.timeAlign === 'calendar' ? 'selected' : ''}>日历对齐</option>
          <option value="launch"   ${state.finance.timeAlign === 'launch'   ? 'selected' : ''}>上线对齐</option>
        </select>
      </div>
      ${renderFinanceRangePicker(state.finance.granularity, state.finance.rangeStart, state.finance.rangeEnd)}
    `;

    host.querySelectorAll('.finance-product').forEach(el => {
      el.addEventListener('change', () => {
        const pid = el.getAttribute('data-pid');
        if (el.checked) state.finance.selectedProductIds.add(pid);
        else state.finance.selectedProductIds.delete(pid);
        renderChart();
      });
    });
    host.querySelector('#finance-metric').addEventListener('change', e => {
      state.finance.metricKey = e.target.value;
      renderControls();
      renderChart();
    });
    host.querySelector('#finance-align').addEventListener('change', e => {
      state.finance.timeAlign = e.target.value;
      renderChart();
    });
    host.querySelectorAll('.finance-gran').forEach(el => {
      el.addEventListener('click', () => {
        const g = el.getAttribute('data-gran');
        state.finance.granularity = g;
        state.finance.rangeStart = null;
        state.finance.rangeEnd = null;
        renderControls();
        renderChart();
      });
    });
    bindFinanceRangePicker(state.finance.granularity, (start, end) => {
      state.finance.rangeStart = start;
      state.finance.rangeEnd = end;
      renderControls();
      renderChart();
    });
  }

  /**
   * HTML5 free-form date/month inputs (operator 2026-05-27 — picker should
   * accept any time, not be restricted to anchor dropdown). Granularity-aware:
   *   day/week → <input type="date"> (YYYY-MM-DD)
   *   month    → <input type="month"> (YYYY-MM)
   * Presets relabel per granularity (4日/4周/4月 + 全部).
   */
  function renderFinanceRangePicker(gran, start, end) {
    const inputType = gran === 'month' ? 'month' : 'date';
    const periodName = gran === 'day' ? '日' : gran === 'week' ? '周' : '月';
    const presets = [
      { n: 4, label: `4${periodName}` },
      { n: 12, label: `12${periodName}` },
      { n: 26, label: `26${periodName}` },
      { n: 52, label: `52${periodName}` },
      { n: 'all', label: '全部' },
    ];
    const presetHtml = presets.map(p =>
      `<button data-preset="${p.n}" class="finance-preset px-2 py-1 bg-gray-800 text-gray-300 hover:bg-gray-700 rounded text-xs">${p.label}</button>`
    ).join(' ');
    const inputCls = 'bg-gray-800 border border-gray-700 text-gray-200 text-xs rounded px-2 py-1';
    return `
      <div class="flex items-center gap-2 mt-2 flex-wrap text-xs text-gray-400">
        <span class="text-gray-500">范围:</span>
        <input type="${inputType}" id="finance-from" value="${start || ''}" class="${inputCls}" />
        <span class="text-gray-500">至</span>
        <input type="${inputType}" id="finance-to"   value="${end   || ''}" class="${inputCls}" />
        <span class="text-gray-600 mx-1">|</span>
        ${presetHtml}
      </div>
    `;
  }

  function bindFinanceRangePicker(gran, onChange) {
    const fromEl = document.getElementById('finance-from');
    const toEl   = document.getElementById('finance-to');
    const trigger = () => {
      const s = fromEl?.value || null;
      const e = toEl?.value || null;
      if (!s || !e) return;
      if (s > e) onChange(e, s);   // auto-swap if reversed
      else onChange(s, e);
    };
    if (fromEl) fromEl.addEventListener('change', trigger);
    if (toEl)   toEl.addEventListener('change', trigger);
    document.querySelectorAll('.finance-preset').forEach(btn => {
      btn.addEventListener('click', () => {
        const n = btn.getAttribute('data-preset');
        const end = lastCompleteAnchor(gran);   // last COMPLETE natural period
        if (n === 'all') {
          const start = gran === 'month' ? '2024-09' : '2024-09-09';   // earliest data day
          onChange(start, end);
        } else {
          const start = shiftBackNPeriods(end, Number(n) - 1, gran);
          onChange(start, end);
        }
      });
    });
  }

  // ── Render: chart + table ──────────────────────────────────────────────────

  async function renderChart() {
    const internals = I();
    if (!internals) return;
    const chartHost = document.getElementById('finance-chart');
    const tableHost = document.getElementById('finance-table');
    if (!chartHost) return;

    const { realignToLaunch } = internals;
    const m = METRIC_BY_KEY[state.finance.metricKey];
    if (!m) return;

    // Filter ids to only products applicable to the current metric. selectedProductIds
    // may include products from other metrics; chart only renders the applicable subset.
    const ids = [...state.finance.selectedProductIds].filter(pid => {
      const p = state.products.find(x => x.id === pid);
      return p && m.applies.includes(p.product_type);
    });
    if (!ids.length) {
      chartHost.innerHTML = `<div class="text-sm text-gray-500 text-center py-12">请勾选至少一个该指标可用产品</div>`;
      tableHost.innerHTML = '';
      return;
    }
    chartHost.innerHTML = `<div class="text-xs text-gray-500 py-12 text-center">loading…</div>`;
    tableHost.innerHTML = '';

    const gran = state.finance.granularity;
    const isLaunch = state.finance.timeAlign === 'launch';

    // Default range = the last DEFAULT_RANGE_N COMPLETE natural periods, aligned
    // to natural week/month boundaries (operator 2026-05-29). The current
    // in-progress week/month is excluded; the free-form picker can override.
    if (!state.finance.rangeStart || !state.finance.rangeEnd) {
      const end = lastCompleteAnchor(gran);
      state.finance.rangeStart = shiftBackNPeriods(end, DEFAULT_RANGE_N - 1, gran);
      state.finance.rangeEnd = end;
    }

    const displayStart = state.finance.rangeStart;
    const displayEnd   = state.finance.rangeEnd;

    // Normalize range to full date strings for internal filtering & fetching.
    // month mode: 'YYYY-MM' → 'YYYY-MM-01' / 'YYYY-MM-{last_day}'.
    const { startDate: normStart, endDate: normEnd } = normalizedRange(displayStart, displayEnd, gran);

    // Fetch widens 1 year back for YoY lookup (in granularity-native format).
    const fetchStart = isLaunch ? '2020-01-01'
                     : displayStart ? (gran === 'month'
                         ? shiftBackOneYear(displayStart, gran) + '-01'
                         : shiftBackOneYear(displayStart, gran))
                     : null;
    const fetchEnd = isLaunch ? '2035-12-31' : normEnd;

    const seriesByPid = {};
    await Promise.all(ids.map(async pid => {
      seriesByPid[pid] = await fetchFinanceSeries(pid, m, gran, fetchStart, fetchEnd);
    }));

    // productsData_full has the WIDE range (for YoY lookups in summaryMap).
    // productsData_display filters to selected range (chart + table render).
    const productsData_full = ids.map(pid => {
      let series = seriesByPid[pid] || [];
      if (isLaunch && series.length) {
        series = realignToLaunch(series, series[0].date, gran);
      }
      const product = state.products.find(p => p.id === pid);
      return { pid, name: product ? product.name : pid, series };
    });
    // x format depends on gran: day/week='YYYY-MM-DD', month='YYYY-MM'.
    // displayStart/End are in the SAME format → direct string compare works.
    const inDisplayRange = (x) => {
      if (isLaunch) return true;
      if (!displayStart || !displayEnd) return true;
      return String(x) >= displayStart && String(x) <= displayEnd;
    };
    const productsData = productsData_full.map(p => ({
      ...p,
      series: p.series.filter(pt => inDisplayRange(pt.x)),
    }));

    // Build summary map from FULL (wide) data so YoY/PoP lookups work even when
    // the prev-period date falls outside the display range.
    const summaryMap = buildSummaryMap(productsData_full, gran);

    renderControls();
    drawChart(chartHost, productsData, m, summaryMap, gran);
    const pieHost = document.getElementById('finance-pie');
    if (pieHost) drawPie(pieHost, productsData, m);
    drawTable(tableHost, productsData, m, summaryMap);
  }

  // ── 同比 / 环比 helpers ─────────────────────────────────────────────────────

  /** Go one period back (YYYY-MM-DD for day/week, YYYY-MM for month). */
  function shiftBackOnePeriod(x, granularity) {
    if (granularity === 'month') {
      const [y, m] = String(x).split('-');
      const month0 = Number(m) - 1;        // 0-indexed for Date math
      const d = new Date(Date.UTC(Number(y), month0 - 1, 1));
      const ny = d.getUTCFullYear();
      const nm = String(d.getUTCMonth() + 1).padStart(2, '0');
      return `${ny}-${nm}`;
    }
    const d = new Date(String(x) + 'T00:00:00');
    d.setDate(d.getDate() - (granularity === 'week' ? 7 : 1));
    const y = d.getFullYear(), mo = String(d.getMonth() + 1).padStart(2, '0'), da = String(d.getDate()).padStart(2, '0');
    return `${y}-${mo}-${da}`;
  }

  /**
   * Go one year back. Day/month use strict calendar (-1 year). Week aligns
   * APPROXIMATELY: 2026-02 week-1 matches 2025-02 week-1 — operator's spec
   * 2026-05-27. Implementation: shift -1 year then snap to nearest Sunday so
   * the resulting date stays a week-ending Sunday and falls in roughly the
   * same calendar-week-of-month slot.
   */
  function shiftBackOneYear(x, granularity) {
    if (granularity === 'month') {
      const [y, m] = String(x).split('-');
      return `${Number(y) - 1}-${m}`;
    }
    const d = new Date(String(x) + 'T00:00:00');
    d.setFullYear(d.getFullYear() - 1);
    if (granularity === 'week') {
      const day = d.getDay();  // 0=Sun
      if (day !== 0) {
        const fwd = (7 - day) % 7;
        const back = day;
        d.setDate(d.getDate() + (fwd <= back ? fwd : -back));
      }
    }
    const y = d.getFullYear(), mo = String(d.getMonth() + 1).padStart(2, '0'), da = String(d.getDate()).padStart(2, '0');
    return `${y}-${mo}-${da}`;
  }

  /**
   * Precompute a Map<x, {val, prevX, prevVal, pop, yoyX, yoyVal, yoy}> for
   * every x-tick across the 总和 series. Used by the hover handler so the
   * summary strip + table cells can lookup instantly.
   */
  function buildSummaryMap(productsData, granularity) {
    const sumByX = buildRowSum(productsData);
    const out = new Map();
    for (const [x, val] of sumByX.entries()) {
      const prevX = shiftBackOnePeriod(x, granularity);
      const prevVal = sumByX.has(prevX) ? sumByX.get(prevX) : null;
      const yoyX = shiftBackOneYear(x, granularity);
      const yoyVal = sumByX.has(yoyX) ? sumByX.get(yoyX) : null;
      const pop = (prevVal != null && prevVal !== 0) ? ((val - prevVal) / prevVal) * 100 : null;
      const yoy = (yoyVal != null && yoyVal !== 0) ? ((val - yoyVal) / yoyVal) * 100 : null;
      out.set(x, { val, prevX, prevVal, pop, yoyX, yoyVal, yoy });
    }
    return out;
  }

  function fmtPct(pct) {
    if (pct == null || !Number.isFinite(pct)) return '<span class="text-gray-500">—</span>';
    const sign = pct >= 0 ? '+' : '';
    const color = pct >= 0 ? '#34d399' : '#f87171';   // green up, red down
    const arrow = pct >= 0 ? '▲' : '▼';
    return `<span style="color:${color}">${arrow} ${sign}${pct.toFixed(1)}%</span>`;
  }

  /**
   * Render the summary strip shell. The actual values are filled by
   * updateSummaryStrip() on chart hover (default = latest x-tick).
   */
  function renderSummaryStripShell(granularity) {
    const granLabel = granularity === 'day' ? '日' : granularity === 'week' ? '周' : '月';
    const popLabel = granularity === 'day' ? '环比(昨日)' : granularity === 'week' ? '环比(上周)' : '环比(上月)';
    const yoyLabel = `同比(去年同${granLabel})`;
    return `
      <div id="finance-summary-strip"
        class="flex items-center gap-5 mt-2 text-xs text-gray-300 px-1 py-1 bg-gray-900/30 rounded"
        data-pop-label="${popLabel}" data-yoy-label="${yoyLabel}">
        <div id="finance-summary-content">…</div>
      </div>
    `;
  }

  /** Fill the summary strip for a specific x-tick. */
  function updateSummaryStrip(x, summaryMap, metric) {
    const strip = document.getElementById('finance-summary-strip');
    const content = document.getElementById('finance-summary-content');
    if (!strip || !content) return;
    const popLabel = strip.getAttribute('data-pop-label');
    const yoyLabel = strip.getAttribute('data-yoy-label');
    const s = summaryMap.get(x);
    if (!s) {
      content.innerHTML = `<span class="text-gray-500">${escapeText(x)}: 无数据</span>`;
      return;
    }
    content.innerHTML = `
      <div class="flex items-center gap-5">
        <div>本期 <span class="text-gray-500">${escapeText(x)}</span>:
          <b class="text-gray-100">${fmtValue(metric, s.val)}</b></div>
        <div>${popLabel}: ${fmtPct(s.pop)}
          <span class="text-gray-500 ml-1">(vs ${escapeText(s.prevX)}=${fmtValue(metric, s.prevVal)})</span></div>
        <div>${yoyLabel}: ${fmtPct(s.yoy)}
          <span class="text-gray-500 ml-1">(vs ${escapeText(s.yoyX)}=${fmtValue(metric, s.yoyVal)})</span></div>
      </div>
    `;
  }

  function buildRowSum(productsData) {
    const byX = new Map();
    for (const p of productsData) {
      for (const pt of p.series) {
        if (pt.y == null || Number.isNaN(Number(pt.y))) continue;
        byX.set(pt.x, (byX.get(pt.x) || 0) + Number(pt.y));
      }
    }
    return byX;
  }

  function buildColSum(productsData) {
    const byPid = new Map();
    for (const p of productsData) {
      let s = 0;
      for (const pt of p.series) if (pt.y != null && !Number.isNaN(Number(pt.y))) s += Number(pt.y);
      byPid.set(p.pid, s);
    }
    return byPid;
  }

  function drawChart(host, productsData, metric, summaryMap, granularity) {
    const internals = I();
    const { PRODUCT_COLORS, buildCompareXAxes } = internals;

    // 同比 / 环比 summary strip BELOW the chart (operator 2026-05-27 — tooltip
    // was covering it when above). Hover-driven.
    const stripHtml = renderSummaryStripShell(granularity);

    host.innerHTML = `<div class="w-full" style="height: 320px;" id="finance-echarts"></div>${stripHtml}`;
    const dom = document.getElementById('finance-echarts');
    const chart = echarts.init(dom, null, { renderer: 'canvas' });

    const allX = new Set();
    for (const p of productsData) for (const pt of p.series) allX.add(pt.x);

    // For finance, all metrics are additive — always show 总和 line when 2+ products.
    let sumByX = null;
    if (productsData.length >= 2) {
      sumByX = buildRowSum(productsData);
      for (const x of sumByX.keys()) allX.add(x);
    }
    const xs = [...allX].sort((a, b) =>
      typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b)));

    const series = productsData.map(p => {
      const byX = new Map(p.series.map(r => [r.x, r.y]));
      return {
        name: p.name,
        type: 'line',
        showSymbol: false,
        smooth: false,
        connectNulls: false,
        data: xs.map(x => byX.has(x) ? byX.get(x) : null),
        lineStyle: { width: 2 },
        itemStyle: { color: PRODUCT_COLORS[p.pid] || '#94a3b8' },
      };
    });

    if (sumByX) {
      series.push({
        name: '总和',
        type: 'line',
        showSymbol: false,
        smooth: false,
        connectNulls: false,
        data: xs.map(x => sumByX.has(x) ? sumByX.get(x) : null),
        lineStyle: { width: 3, type: 'dashed' },
        itemStyle: { color: '#fbbf24' },
        emphasis: { focus: 'series' },
      });
    }

    const xAxisLabel = state.finance.timeAlign === 'launch' ? '上线后第 N 期' : '日期';
    const xa = buildCompareXAxes(xs, { name: xAxisLabel, nameGap: 28, nameTextStyle: { color: '#64748b', fontSize: 11 }, fontSize: 10 });
    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', backgroundColor: '#1e2235', borderColor: '#2a2d3e',
        textStyle: { color: '#e2e8f0' },
        formatter: params => {
          if (!Array.isArray(params) || !params.length) return '';
          const head = `<div style="margin-bottom:4px;color:#cbd5e1;font-size:11px">${params[0].axisValueLabel ?? params[0].name ?? ''}</div>`;
          // 总和(or sum across products if no explicit 总和 line) for pct calc.
          const sumEntry = params.find(s => s.seriesName === '总和');
          const sumVal = sumEntry && sumEntry.value != null
            ? Number(sumEntry.value)
            : params.filter(s => s.seriesName !== '总和')
                    .reduce((acc, s) => acc + (Number(s.value) || 0), 0);
          const body = params.map(s => {
            const val = s.value;
            const valStr = `<b>${fmtValue(metric, val)}</b>`;
            const showPct = s.seriesName !== '总和' && val != null && sumVal !== 0;
            const pctStr = showPct
              ? ` <span style="color:#94a3b8">(${((Number(val) / sumVal) * 100).toFixed(1)}%)</span>`
              : '';
            return `${s.marker}${s.seriesName}: ${valStr}${pctStr}`;
          }).join('<br/>');
          return head + body;
        } },
      legend: { type: 'scroll', textStyle: { color: '#cbd5e1' }, pageTextStyle: { color: '#94a3b8' }, top: 0 },
      grid: { left: 56, right: 24, top: 40, bottom: 36 + xa.extraGridBottom, containLabel: true },
      xAxis: xa.xAxis,
      yAxis: { type: 'value',
        axisLabel: { color: '#64748b', fontSize: 11, formatter: v => fmtValue(metric, v) },
        splitLine: { lineStyle: { color: '#1e2235' } } },
      series,
    });

    // Hover-driven 同比/环比: update strip on axisPointer movement; default
    // to the latest x in displayed range when not hovering.
    const defaultX = xs[xs.length - 1];
    updateSummaryStrip(defaultX, summaryMap, metric);
    chart.on('updateAxisPointer', (e) => {
      const info = (e && e.axesInfo && e.axesInfo[0]) || null;
      const idx = info ? info.value : -1;
      if (typeof idx === 'number' && idx >= 0 && idx < xs.length) {
        updateSummaryStrip(xs[idx], summaryMap, metric);
      }
    });
    chart.on('globalout', () => updateSummaryStrip(defaultX, summaryMap, metric));
  }

  /**
   * Pie chart: each selected product's share of the metric total over the
   * displayed time range. Re-renders whenever productsData changes (which
   * means range / metric / product selection changed). Operator 2026-05-27.
   */
  function drawPie(host, productsData, metric) {
    const internals = I();
    const { PRODUCT_COLORS } = internals;

    if (!productsData.length) {
      host.innerHTML = '<div class="text-xs text-gray-500 text-center py-12">无数据</div>';
      return;
    }

    const colSum = buildColSum(productsData);
    const total = [...colSum.values()].reduce((s, v) => s + v, 0);
    const dataPoints = productsData.map(p => ({
      name: p.name,
      value: Math.max(0, colSum.get(p.pid) || 0),
      itemStyle: { color: PRODUCT_COLORS[p.pid] || '#94a3b8' },
    })).filter(d => d.value > 0);

    if (!dataPoints.length || total <= 0) {
      host.innerHTML = '<div class="text-xs text-gray-500 text-center py-12">选中范围内无金额数据</div>';
      return;
    }

    host.innerHTML = `
      <div class="text-xs text-gray-400 mb-1">${escapeText(metric.label)} · 选中范围 占比</div>
      <div class="w-full" style="height: 340px;" id="finance-pie-echarts"></div>
    `;
    const dom = document.getElementById('finance-pie-echarts');
    const chart = echarts.init(dom, null, { renderer: 'canvas' });
    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'item', backgroundColor: '#1e2235', borderColor: '#2a2d3e',
        textStyle: { color: '#e2e8f0' },
        formatter: p => {
          const pct = total > 0 ? ((p.value / total) * 100).toFixed(1) : '0.0';
          return `${p.marker}${p.name}<br/><b>${fmtValue(metric, p.value)}</b> (${pct}%)`;
        } },
      legend: { type: 'scroll', orient: 'horizontal', bottom: 0,
        textStyle: { color: '#cbd5e1', fontSize: 11 },
        pageTextStyle: { color: '#94a3b8' } },
      series: [{
        name: metric.label,
        type: 'pie',
        radius: ['38%', '62%'],
        center: ['50%', '46%'],
        avoidLabelOverlap: true,
        label: { color: '#cbd5e1', fontSize: 10, formatter: p => `${p.name}\n${((p.value / total) * 100).toFixed(1)}%` },
        labelLine: { lineStyle: { color: '#475569' } },
        emphasis: { itemStyle: { shadowBlur: 10, shadowOffsetX: 0, shadowColor: 'rgba(0, 0, 0, 0.5)' } },
        data: dataPoints,
      }],
    });
  }

  function drawTable(host, productsData, metric, summaryMap) {
    const internals = I();
    const { PRODUCT_COLORS } = internals;

    if (!productsData.length || !productsData[0].series.length) {
      host.innerHTML = '<div class="text-xs text-gray-500 text-center py-3">no data</div>';
      return;
    }

    // Table x-ticks = same set the chart uses; newest first.
    const allX = new Set();
    for (const p of productsData) for (const pt of p.series) allX.add(pt.x);
    const xs = [...allX].sort((a, b) =>
      typeof a === 'number' && typeof b === 'number' ? b - a : String(b).localeCompare(String(a)));

    const showSum = productsData.length >= 2;
    const rowSum = showSum ? buildRowSum(productsData) : null;
    const colSum = buildColSum(productsData);
    const grandTotal = [...colSum.values()].reduce((s, v) => s + v, 0);

    const tdBase = 'py-1 px-2 whitespace-nowrap';
    const headTd = 'py-1 px-2 whitespace-nowrap font-semibold sticky top-0 bg-gray-900/95';
    const productHeaders = productsData.map(p =>
      `<th class="${headTd}" style="color: ${PRODUCT_COLORS[p.pid] || '#9ca3af'}">${escapeText(p.name)}</th>`
    ).join('');
    const sumHeaderHorz = showSum ? `<th class="${headTd}" style="color: #fbbf24">总和(横)</th>` : '';
    const popYoyHeader = `
      <th class="${headTd}" style="color: #9ca3af">环比</th>
      <th class="${headTd}" style="color: #9ca3af">同比</th>`;

    let body = '';
    for (const x of xs) {
      const sumVal = showSum ? (rowSum.has(x) ? rowSum.get(x) : null) : null;
      const summary = summaryMap ? summaryMap.get(x) : null;
      body += `<tr class="border-b border-gray-900/60">
        <td class="${tdBase} text-gray-500">${escapeText(x)}</td>
        ${productsData.map(p => {
          const found = p.series.find(r => r.x === x);
          return `<td class="${tdBase}">${fmtValue(metric, found ? found.y : null)}</td>`;
        }).join('')}
        ${showSum ? `<td class="${tdBase}" style="color: #fbbf24"><b>${fmtValue(metric, sumVal)}</b></td>` : ''}
        <td class="${tdBase}">${summary ? fmtPct(summary.pop) : '<span class="text-gray-500">—</span>'}</td>
        <td class="${tdBase}">${summary ? fmtPct(summary.yoy) : '<span class="text-gray-500">—</span>'}</td>
      </tr>`;
    }
    const footRow = `<tr class="border-t-2 border-gray-700 bg-gray-900/50">
      <td class="${tdBase}" style="color: #fbbf24"><b>总和(纵)</b></td>
      ${productsData.map(p =>
        `<td class="${tdBase}" style="color: #fbbf24"><b>${fmtValue(metric, colSum.get(p.pid))}</b></td>`
      ).join('')}
      ${showSum ? `<td class="${tdBase}" style="color: #fbbf24; background: #2a2010;"><b>${fmtValue(metric, grandTotal)}</b></td>` : ''}
      <td class="${tdBase} text-gray-600">—</td>
      <td class="${tdBase} text-gray-600">—</td>
    </tr>`;

    host.innerHTML = `
      <div style="max-height: 360px; overflow: auto;">
        <table class="text-left text-gray-300 text-xs" style="min-width: max-content;">
          <thead><tr class="border-b border-gray-800">
            <th class="${headTd}">${state.finance.timeAlign === 'launch' ? '期序号' : '日期'}</th>
            ${productHeaders}
            ${sumHeaderHorz}
            ${popYoyHeader}
          </tr></thead>
          <tbody>${body}</tbody>
          <tfoot>${footRow}</tfoot>
        </table>
      </div>
    `;
  }

  async function activate({ products }) {
    state.products = products || [];
    if (!state.initialized) state.initialized = true;
    renderControls();
    await renderChart();
  }

  window.FinancePage = { activate, _internals: { state, METRICS, METRIC_BY_KEY } };
})();
