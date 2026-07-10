(function () {
  'use strict';

  let products = [];
  let selectedProductId = null;

  function canOpen() {
    const user = window.currentUser || {};
    return Boolean(user.canManageUsers) || String(user.email || '').toLowerCase() === 'louisdong1231@gmail.com';
  }

  function fmtNumber(value) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return Math.round(n).toLocaleString('en-US');
  }

  function fmtMoney(value) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function root() {
    return document.getElementById('admin-database-root');
  }

  function metricCell(value, formatter = fmtNumber, extra = '') {
    const missing = value === null || value === undefined || value === '';
    return `<td class="py-2 pr-4 text-right ${missing ? 'text-red-300' : 'text-gray-100'}">${formatter(value)}${extra}</td>`;
  }

  function pairedMetricCell(eventValue, lastTouchValue, formatter = fmtNumber) {
    const eventMissing = eventValue === null || eventValue === undefined || eventValue === '';
    const lastMissing = lastTouchValue === null || lastTouchValue === undefined || lastTouchValue === '';
    return `
      <td class="py-2 pr-4 text-right whitespace-nowrap ${eventMissing || lastMissing ? 'text-red-300' : 'text-gray-100'}">
        <span class="${eventMissing ? 'text-red-300' : 'text-gray-100'}">${formatter(eventValue)}</span>
        <span class="text-gray-600 px-1">|</span>
        <span class="${lastMissing ? 'text-red-300' : 'text-gray-100'}">${formatter(lastTouchValue)}</span>
      </td>
    `;
  }

  function rowMetric(row, path) {
    return path.split('.').reduce((obj, key) => obj == null ? undefined : obj[key], row);
  }

  function fmtAuditValue(field, value) {
    if (field === 'total_revenue') return fmtMoney(value);
    return fmtNumber(value);
  }

  function fieldLabel(field) {
    return ({
      event_reach: 'Event 曝光',
      event_clicks: 'Event 点击',
      event_conversions: 'Event 转化',
      event_wishlist_adds: 'Event 愿望单',
      last_touch_reach: 'Last-touch 曝光',
      last_touch_clicks: 'Last-touch 点击',
      last_touch_conversions: 'Last-touch 转化',
      last_touch_wishlist_adds: 'Last-touch 愿望单',
      new_users: '新增用户',
      paid_users: '付费用户',
      active_users: '活跃用户',
      total_revenue: '总收入',
    })[field] || field;
  }

  async function loadProducts() {
    const res = await fetch('/api/admin-database/products', { credentials: 'same-origin' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) throw new Error(json.error || `http ${res.status}`);
    products = json.data || [];
    if (!selectedProductId && products.length) selectedProductId = products[0].id;
  }

  async function loadRows(productId) {
    const res = await fetch(`/api/admin-database/products/${encodeURIComponent(productId)}/weekly-check`, {
      credentials: 'same-origin',
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) throw new Error(json.error || `http ${res.status}`);
    return json.data;
  }

  async function auditFix(productId) {
    const res = await fetch(`/api/admin-database/products/${encodeURIComponent(productId)}/audit-fix`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      const err = new Error(json.error || `http ${res.status}`);
      err.payload = json.data;
      throw err;
    }
    return json.data;
  }

  function renderFrame(statusHtml = '') {
    const host = root();
    if (!host) return;
    host.innerHTML = `
      <div class="px-6 py-4 space-y-4">
        <div class="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-3">
          <div>
            <h2 class="text-lg font-bold text-white">管理员数据库</h2>
            <p class="text-sm text-slate-400 mt-1">快速核对各游戏最近 4 周核心指标；自动核对会重新读取 Meta 后修正本地数据库。</p>
          </div>
          <div class="flex items-center gap-2">
            <label for="admin-db-product" class="text-xs text-slate-500">游戏:</label>
            <select id="admin-db-product"
              class="bg-gray-800 border border-gray-700 text-gray-200 text-sm rounded-md px-3 py-2 w-72 focus:outline-none focus:border-blue-500">
              ${products.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === selectedProductId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
            </select>
            <button id="admin-db-audit-fix"
              class="bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 disabled:text-gray-500 text-white text-sm font-semibold rounded-md px-3 py-2 transition-colors">
              对比 Meta 并修正
            </button>
          </div>
        </div>
        <div id="admin-db-status">${statusHtml}</div>
      </div>
    `;
    const select = document.getElementById('admin-db-product');
    select?.addEventListener('change', () => {
      selectedProductId = select.value;
      render();
    });
    document.getElementById('admin-db-audit-fix')?.addEventListener('click', runAuditFix);
  }

  function renderAuditResult(result, warning = '') {
    const changes = result?.changes || [];
    const jobs = result?.jobs || [];
    const failed = jobs.filter(job => !job.ok);
    return `
      <div class="mt-4 bg-gray-950/50 border ${failed.length || warning ? 'border-amber-700/60' : 'border-green-800/60'} rounded-lg p-3">
        <div class="flex items-center justify-between gap-3">
          <div class="text-sm font-semibold ${failed.length || warning ? 'text-amber-300' : 'text-green-300'}">
            ${warning ? escapeHtml(warning) : `Meta 核对完成，修正 ${changes.length} 个字段`}
          </div>
          <div class="text-xs text-gray-500">任务 ${jobs.filter(job => job.ok).length}/${jobs.length}</div>
        </div>
        ${failed.length ? `
          <div class="mt-2 text-xs text-red-300 space-y-1">
            ${failed.slice(0, 4).map(job => `<div>${escapeHtml(job.snapshotDate)} ${escapeHtml(job.panel)} ${escapeHtml(job.attribution || '')}: ${escapeHtml(job.error || 'failed')}</div>`).join('')}
          </div>
        ` : ''}
        <div class="mt-3 overflow-x-auto">
          <table class="w-full min-w-[720px] text-xs">
            <thead class="text-gray-500 border-b border-gray-800">
              <tr>
                <th class="py-2 pr-4 text-left font-medium">周结束日</th>
                <th class="py-2 pr-4 text-left font-medium">字段</th>
                <th class="py-2 pr-4 text-right font-medium">原本地值</th>
                <th class="py-2 pr-4 text-right font-medium">Meta 修正后</th>
              </tr>
            </thead>
            <tbody>
              ${changes.length ? changes.slice(0, 80).map(change => `
                <tr class="border-b border-gray-900">
                  <td class="py-2 pr-4 text-gray-300">${escapeHtml(change.snapshot_date)}</td>
                  <td class="py-2 pr-4 text-gray-300">${escapeHtml(fieldLabel(change.field))}</td>
                  <td class="py-2 pr-4 text-right text-red-300">${fmtAuditValue(change.field, change.before)}</td>
                  <td class="py-2 pr-4 text-right text-green-300">${fmtAuditValue(change.field, change.after)}</td>
                </tr>
              `).join('') : `
                <tr><td colspan="4" class="py-3 text-center text-gray-500">没有发现需要修正的字段。</td></tr>
              `}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderTable(data, auditHtml = '') {
    const host = document.getElementById('admin-db-status');
    if (!host) return;
    const rows = data.rows || [];
    const requiredFields = [
      'event_surface.reach',
      'event_surface.clicks',
      'event_surface.conversions',
      'event_surface.wishlist_adds',
      'last_touch_surface.reach',
      'last_touch_surface.clicks',
      'last_touch_surface.conversions',
      'last_touch_surface.wishlist_adds',
      'new_users',
      'paid_users',
      'active_users',
      'total_revenue',
    ];
    const missingCount = rows.reduce((sum, row) => {
      return sum + requiredFields
        .filter(key => {
          const value = rowMetric(row, key);
          return value === null || value === undefined || value === '';
        }).length;
    }, 0);
    host.innerHTML = `
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div class="bg-gray-900/60 border border-gray-800 rounded-lg p-3">
          <div class="text-xs text-gray-500">当前游戏</div>
          <div class="text-sm font-semibold text-white mt-1">${escapeHtml(data.product.name)}</div>
        </div>
        <div class="bg-gray-900/60 border border-gray-800 rounded-lg p-3">
          <div class="text-xs text-gray-500">周数</div>
          <div class="text-sm font-semibold text-white mt-1">${rows.length}/4</div>
        </div>
        <div class="bg-gray-900/60 border border-gray-800 rounded-lg p-3">
          <div class="text-xs text-gray-500">缺失字段</div>
          <div class="text-sm font-semibold ${missingCount ? 'text-red-300' : 'text-green-300'} mt-1">${missingCount}</div>
        </div>
        <div class="bg-gray-900/60 border border-gray-800 rounded-lg p-3">
          <div class="text-xs text-gray-500">付费用户来源</div>
          <div class="text-sm font-semibold text-amber-300 mt-1">copies / IAP proxy</div>
        </div>
      </div>

      <div class="bg-gray-900/40 border border-gray-800 rounded-lg overflow-x-auto mt-4">
        <table class="w-full min-w-[1160px] text-xs">
          <thead class="bg-gray-950/60 text-gray-500 border-b border-gray-800">
            <tr>
              <th class="py-2 pl-4 pr-4 text-left font-medium" rowspan="2">周结束日</th>
              <th class="py-2 pr-4 text-center font-medium border-l border-gray-800" colspan="4">Funnel（Event | Last-touch）</th>
              <th class="py-2 pr-4 text-center font-medium border-l border-gray-800" colspan="5">产品指标</th>
            </tr>
            <tr>
              <th class="py-2 pr-4 text-right font-medium border-l border-gray-800">曝光</th>
              <th class="py-2 pr-4 text-right font-medium">点击</th>
              <th class="py-2 pr-4 text-right font-medium">转化</th>
              <th class="py-2 pr-4 text-right font-medium">愿望单</th>
              <th class="py-2 pr-4 text-right font-medium border-l border-gray-800">新增用户</th>
              <th class="py-2 pr-4 text-right font-medium">付费用户</th>
              <th class="py-2 pr-4 text-right font-medium">活跃用户</th>
              <th class="py-2 pr-4 text-right font-medium">总收入</th>
              <th class="py-2 pr-4 text-left font-medium">付费用户来源</th>
            </tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map(row => `
              <tr class="border-b border-gray-900/80 hover:bg-gray-800/30">
                <td class="py-2 pl-4 pr-4 text-gray-300 whitespace-nowrap">${escapeHtml(row.snapshot_date)}</td>
                ${pairedMetricCell(row.event_surface?.reach, row.last_touch_surface?.reach)}
                ${pairedMetricCell(row.event_surface?.clicks, row.last_touch_surface?.clicks)}
                ${pairedMetricCell(row.event_surface?.conversions, row.last_touch_surface?.conversions)}
                ${pairedMetricCell(row.event_surface?.wishlist_adds, row.last_touch_surface?.wishlist_adds)}
                ${metricCell(row.new_users)}
                ${metricCell(row.paid_users)}
                ${metricCell(row.active_users)}
                ${metricCell(row.total_revenue, fmtMoney)}
                <td class="py-2 pr-4 text-left text-gray-500">${escapeHtml(row.paid_users_source || '—')}</td>
              </tr>
            `).join('') : `
              <tr><td colspan="10" class="py-6 text-center text-gray-500">这个游戏目前没有周数据。</td></tr>
            `}
          </tbody>
        </table>
      </div>
      ${auditHtml}
    `;
  }

  async function runAuditFix() {
    if (!selectedProductId) return;
    const button = document.getElementById('admin-db-audit-fix');
    const status = document.getElementById('admin-db-status');
    try {
      if (button) {
        button.disabled = true;
        button.textContent = '正在对比 Meta...';
      }
      const currentData = await loadRows(selectedProductId);
      renderTable(currentData, `
        <div class="mt-4 bg-blue-950/30 border border-blue-800/60 rounded-lg p-3 text-sm text-blue-200">
          正在打开 Meta 并重新抓取当前游戏近 4 周数据。这个过程可能需要几分钟，请不要重复点击。
        </div>
      `);
      const result = await auditFix(selectedProductId);
      renderTable({ product: result.product, rows: result.rows }, renderAuditResult(result));
    } catch (err) {
      const latest = await loadRows(selectedProductId).catch(() => null);
      const result = err.payload;
      const auditHtml = result
        ? renderAuditResult(result, err.message || String(err))
        : `<div class="mt-4 bg-red-950/30 border border-red-800/60 rounded-lg p-3 text-sm text-red-300">Meta 对比失败: ${escapeHtml(err.message || String(err))}</div>`;
      if (latest) renderTable(latest, auditHtml);
      else if (status) status.innerHTML = auditHtml;
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = '对比 Meta 并修正';
      }
    }
  }

  async function render() {
    if (!canOpen()) return;
    try {
      if (!products.length) await loadProducts();
      renderFrame('<div class="text-xs text-gray-500">loading...</div>');
      if (!selectedProductId) {
        document.getElementById('admin-db-status').innerHTML = '<div class="text-xs text-gray-500">没有可用游戏。</div>';
        return;
      }
      const data = await loadRows(selectedProductId);
      renderTable(data);
    } catch (err) {
      renderFrame(`<div class="text-xs text-red-400">加载失败: ${escapeHtml(err.message || String(err))}</div>`);
    }
  }

  window.AdminDatabasePage = { activate: render };
})();
