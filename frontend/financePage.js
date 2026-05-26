/**
 * financePage.js — Financial Analysis page (top-level mode peer of 单品 / 对比).
 *
 * Layout: N products × 1 metric — a 1:1 port of Compare > Section A.
 *
 * The single addition (operator spec 2026-05-25): when the selected metric is
 * `total_revenue`, the chart shows an extra "总和" line summing the selected
 * products' values per x-tick, and the table appends a 总和 column. For all
 * other metrics the SUM rendering is suppressed (sum of e.g. retention %
 * across products is meaningless).
 *
 * Implementation: uses ComparePage._internals for METRICS, shadow fetching,
 * shared formatters, and range/granularity pill helpers — no duplication of
 * the data-extraction or DOM-binding logic that Section A already owns.
 */

(function () {
  if (typeof window === 'undefined') return;

  const I = () => (window.ComparePage && window.ComparePage._internals) || null;

  const API = window.API_BASE || '/api';
  void API; // kept for parity with comparePage; internals already encapsulate fetches.

  const state = {
    initialized: false,
    products: [],
    availableWeeks: [],
    finance: {
      selectedProductIds: new Set(),
      metricKey: 'total_revenue',
      granularity: 'week',          // 'day' | 'week' | 'month' (month follows section A behavior)
      timeAlign: 'calendar',         // 'calendar' | 'launch'
      rangeStart: null,
      rangeEnd: null,
    },
  };

  function compatibleProducts(metric) {
    return state.products.filter(p => metric.applies.includes(p.product_type));
  }

  function renderControls() {
    const internals = I();
    if (!internals) return;
    const host = document.getElementById('finance-controls');
    if (!host) return;

    const { METRICS, METRIC_BY_KEY, productTypeShort, renderGranularityPill, renderRangeRow, bindRangeRow } = internals;
    const m = METRIC_BY_KEY[state.finance.metricKey] || METRIC_BY_KEY['total_revenue'];
    state.finance.metricKey = m.key;

    const eligible = compatibleProducts(m);
    // Drop any selected product that doesn't apply to the new metric
    for (const pid of [...state.finance.selectedProductIds]) {
      if (!eligible.find(p => p.id === pid)) state.finance.selectedProductIds.delete(pid);
    }
    // Auto-select the first eligible product if nothing's selected
    if (state.finance.selectedProductIds.size === 0 && eligible.length) {
      state.finance.selectedProductIds.add(eligible[0].id);
    }

    const productCheckboxes = eligible.map(p => {
      const checked = state.finance.selectedProductIds.has(p.id);
      const typeTag = productTypeShort ? productTypeShort(p.product_type) : (p.product_type || '');
      return `
        <label class="inline-flex items-center gap-1 mr-3 mb-1 text-xs text-gray-300">
          <input type="checkbox" class="finance-product" data-pid="${p.id}" ${checked ? 'checked' : ''} />
          ${escapeText(p.name || p.id)}
          <span class="text-[10px] text-gray-500">[${escapeText(typeTag)}]</span>
        </label>`;
    }).join('');

    const metricOptions = METRICS
      .filter(x => x.applies.some(a => ['paid', 'free_iap', 'free_referral'].includes(a)))
      .map(x => `<option value="${x.key}" ${x.key === state.finance.metricKey ? 'selected' : ''}>${escapeText(x.label)}</option>`)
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
      ${renderRangeRow('finance', state.availableWeeks, state.finance.rangeStart, state.finance.rangeEnd)}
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
        renderControls();
        renderChart();
      });
    });
    bindRangeRow('finance', state.availableWeeks, (start, end) => {
      state.finance.rangeStart = start;
      state.finance.rangeEnd = end;
      renderControls();
      renderChart();
    });
  }

  function escapeText(s) {
    const internals = I();
    if (internals && internals.escapeHtml) return internals.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  async function renderChart() {
    const internals = I();
    if (!internals) return;
    const chartHost = document.getElementById('finance-chart');
    const tableHost = document.getElementById('finance-table');
    if (!chartHost) return;

    const { METRIC_BY_KEY, fetchShadowSeries, shadowAvailableWeeks, defaultRangeFromWeeks,
      SHADOW_WIDE_START, SHADOW_WIDE_END, addDaysIso, realignToLaunch } = internals;
    const m = METRIC_BY_KEY[state.finance.metricKey];
    if (!m) return;

    const ids = [...state.finance.selectedProductIds];
    if (!ids.length) {
      chartHost.innerHTML = `<div class="text-sm text-gray-500 text-center py-12">请勾选至少一个产品</div>`;
      tableHost.innerHTML = '';
      return;
    }
    chartHost.innerHTML = `<div class="text-xs text-gray-500 py-12 text-center">loading…</div>`;
    tableHost.innerHTML = '';

    const period = state.finance.granularity === 'month' ? 'month'
                 : state.finance.granularity === 'day'   ? 'day'
                 : 'week';
    const isLaunch = state.finance.timeAlign === 'launch';

    const queryStart = isLaunch ? SHADOW_WIDE_START
                     : period === 'day' ? addDaysIso(state.finance.rangeStart, -6)
                     : state.finance.rangeStart;
    const queryEnd   = isLaunch ? SHADOW_WIDE_END : state.finance.rangeEnd;

    const seriesByPid = {};
    await Promise.all(ids.map(async pid => {
      seriesByPid[pid] = await fetchShadowSeries(pid, m, period, queryStart, queryEnd);
    }));

    const freshWeeks = await shadowAvailableWeeks(ids, m);
    state.availableWeeks = freshWeeks;
    if (!state.finance.rangeStart || !state.finance.rangeEnd
        || !state.availableWeeks.includes(state.finance.rangeStart)
        || !state.availableWeeks.includes(state.finance.rangeEnd)) {
      const def = defaultRangeFromWeeks(state.availableWeeks);
      state.finance.rangeStart = def.start;
      state.finance.rangeEnd = def.end;
    }

    const productsData = ids.map(pid => {
      let series = seriesByPid[pid] || [];
      if (isLaunch && series.length) {
        series = realignToLaunch(series, series[0].date, state.finance.granularity);
      }
      const product = state.products.find(p => p.id === pid);
      return { pid, name: product ? product.name : pid, series };
    });

    renderControls();
    drawChart(chartHost, productsData, m);
    drawTable(tableHost, productsData, m);
  }

  // ── Sum overlay — only when metric is total_revenue ─────────────────────
  function isSumMetric(metric) {
    return metric && metric.key === 'total_revenue';
  }

  /** Per-x sum across all products' y values; null when no product has data at x. */
  function buildSumSeries(productsData) {
    const byX = new Map();
    for (const p of productsData) {
      for (const pt of p.series) {
        if (pt.y == null || Number.isNaN(Number(pt.y))) continue;
        byX.set(pt.x, (byX.get(pt.x) || 0) + Number(pt.y));
      }
    }
    return [...byX.entries()]
      .sort((a, b) => typeof a[0] === 'number' && typeof b[0] === 'number'
        ? a[0] - b[0]
        : String(a[0]).localeCompare(String(b[0])))
      .map(([x, y]) => ({ x, y }));
  }

  function drawChart(host, productsData, metric) {
    const internals = I();
    const { PRODUCT_COLORS, buildCompareXAxes, fmtMetricValue } = internals;

    host.innerHTML = '<div class="w-full" style="height: 360px;" id="finance-echarts"></div>';
    const dom = document.getElementById('finance-echarts');
    const chart = echarts.init(dom, null, { renderer: 'canvas' });

    const allX = new Set();
    for (const p of productsData) for (const pt of p.series) allX.add(pt.x);

    // Build SUM series (only for total_revenue), and merge its x-values
    let sumSeries = null;
    if (isSumMetric(metric) && productsData.length >= 2) {
      sumSeries = buildSumSeries(productsData);
      for (const pt of sumSeries) allX.add(pt.x);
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

    if (sumSeries) {
      const byX = new Map(sumSeries.map(r => [r.x, r.y]));
      series.push({
        name: '总和',
        type: 'line',
        showSymbol: false,
        smooth: false,
        connectNulls: false,
        data: xs.map(x => byX.has(x) ? byX.get(x) : null),
        lineStyle: { width: 3, type: 'dashed' },
        itemStyle: { color: '#fbbf24' },  // amber — operator's "computed" color convention
        emphasis: { focus: 'series' },
      });
    }

    const xAxisLabel = state.finance.timeAlign === 'launch' ? '上线后第 N 周' : '日期';
    const xa = buildCompareXAxes(xs, { name: xAxisLabel, nameGap: 28, nameTextStyle: { color: '#64748b', fontSize: 11 }, fontSize: 10 });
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
      grid: { left: 56, right: 24, top: 40, bottom: 36 + xa.extraGridBottom, containLabel: true },
      xAxis: xa.xAxis,
      yAxis: { type: 'value',
        axisLabel: { color: '#64748b', fontSize: 11, formatter: v => fmtMetricValue(metric, v) },
        splitLine: { lineStyle: { color: '#1e2235' } } },
      series,
    });
  }

  function drawTable(host, productsData, metric) {
    const internals = I();
    const { PRODUCT_COLORS, fmtMetricValue } = internals;

    if (!productsData.length || !productsData[0].series.length) {
      host.innerHTML = '<div class="text-xs text-gray-500 text-center py-3">no data</div>';
      return;
    }

    const allX = new Set();
    for (const p of productsData) for (const pt of p.series) allX.add(pt.x);
    const xs = [...allX].sort((a, b) =>
      typeof a === 'number' && typeof b === 'number' ? b - a : String(b).localeCompare(String(a))).slice(0, 12);

    const showSum = isSumMetric(metric) && productsData.length >= 2;
    const sumByX = showSum ? (function () {
      const m = new Map();
      for (const p of productsData) for (const pt of p.series) {
        if (pt.y == null || Number.isNaN(Number(pt.y))) continue;
        m.set(pt.x, (m.get(pt.x) || 0) + Number(pt.y));
      }
      return m;
    })() : null;

    const fmtVal = v => fmtMetricValue(metric, v);
    let html = `<table class="w-full text-left text-gray-300">
      <thead><tr class="border-b border-gray-800">
        <th class="py-1 pr-2">${state.finance.timeAlign === 'launch' ? '周序号' : '日期/周'}</th>
        ${productsData.map(p => `<th class="py-1 pr-2" style="color: ${PRODUCT_COLORS[p.pid] || '#9ca3af'}">${escapeText(p.name)}</th>`).join('')}
        ${showSum ? `<th class="py-1 pr-2" style="color: #fbbf24">总和</th>` : ''}
      </tr></thead><tbody>`;
    for (const x of xs) {
      const sumVal = showSum ? (sumByX.has(x) ? sumByX.get(x) : null) : null;
      html += `<tr class="border-b border-gray-900/60">
        <td class="py-1 pr-2 text-gray-500">${x}</td>
        ${productsData.map(p => {
          const found = p.series.find(r => r.x === x);
          return `<td class="py-1 pr-2">${fmtVal(found ? found.y : null)}</td>`;
        }).join('')}
        ${showSum ? `<td class="py-1 pr-2" style="color: #fbbf24"><b>${fmtVal(sumVal)}</b></td>` : ''}
      </tr>`;
    }
    html += '</tbody></table>';
    host.innerHTML = html;
  }

  async function activate({ products }) {
    state.products = products || [];
    if (!state.initialized) state.initialized = true;
    renderControls();
    await renderChart();
  }

  window.FinancePage = { activate, _internals: { state } };
})();
