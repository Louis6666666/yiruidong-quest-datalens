(function () {
  if (typeof window === 'undefined') return;

  const MISSING = '—';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }

  function finiteNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function fmtInt(value) {
    const n = finiteNumber(value);
    return n == null ? MISSING : Math.round(n).toLocaleString();
  }

  function fmtPercent(value) {
    const n = finiteNumber(value);
    return n == null ? MISSING : `${n.toFixed(2)}%`;
  }

  function fmtDuration(seconds) {
    const n = finiteNumber(seconds);
    if (n == null) return MISSING;
    const total = Math.max(0, Math.round(n));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function shortTitle(title) {
    const text = String(title || 'Untitled post');
    return text.length > 42 ? `${text.slice(0, 42)}...` : text;
  }

  function metricValue(row, key) {
    if (key === 'interaction') return (finiteNumber(row.likes) || 0) + (finiteNumber(row.comments) || 0) + (finiteNumber(row.shares) || 0);
    if (key === 'likeRate') {
      const views = finiteNumber(row.views);
      const likes = finiteNumber(row.likes);
      return views && likes != null ? likes / views * 100 : null;
    }
    if (key === 'completeVideo') return row.retentionRate;
    return row[key];
  }

  function metricCell(row, key, formatter = fmtInt) {
    const value = metricValue(row, key);
    return `<td class="px-3 py-2 text-right tabular-nums text-gray-200">${formatter(value)}</td>`;
  }

  function renderThumb(row) {
    return `
      <div class="h-12 w-16 shrink-0 overflow-hidden rounded bg-[#121212] border border-[#333]">
        ${row.thumbnail_url
          ? `<img src="${esc(row.thumbnail_url)}" alt="" class="h-full w-full object-cover">`
          : '<div class="h-full w-full bg-[#202020]"></div>'}
      </div>
    `;
  }

  function renderTikTokTable(rows) {
    if (!rows.length) {
      return `<div class="rounded-md border border-[#3f3f3f] bg-[#282828] py-14 text-center text-gray-400">当前筛选下没有 TikTok 视频数据。</div>`;
    }

    return `
      <div class="rounded-md border border-[#3f3f3f] bg-[#191919] overflow-auto max-h-[calc(100vh-330px)]">
        <table class="min-w-[1420px] w-full table-fixed border-separate border-spacing-0 text-xs">
          <colgroup>
            <col style="width: 330px">
            <col style="width: 170px">
            <col style="width: 105px">
            <col style="width: 92px">
            <col style="width: 112px">
            <col style="width: 104px">
            <col style="width: 94px">
            <col style="width: 104px">
            <col style="width: 104px">
            <col style="width: 94px">
            <col style="width: 132px">
            <col style="width: 132px">
            <col style="width: 122px">
          </colgroup>
          <thead class="sticky top-0 z-20 bg-[#303030] text-[11px] uppercase tracking-wide text-gray-300">
            <tr>
              <th class="sticky left-0 z-30 bg-[#303030] px-3 py-2 text-left font-semibold border-b border-[#444]">视频</th>
              <th class="px-3 py-2 text-left font-semibold border-b border-[#444]">账号名称</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">views</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">duration</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">interaction</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">like rate</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">likes</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">comments</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">favorites</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">shares</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">3s completion rate</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">6s completion rate</th>
              <th class="px-3 py-2 text-right font-semibold border-b border-[#444]">complete video</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(row => `
              <tr class="group border-b border-[#2d2d2d] hover:bg-[#232323]">
                <td class="sticky left-0 z-10 bg-[#191919] group-hover:bg-[#232323] px-3 py-2 border-b border-[#2d2d2d]">
                  <div class="flex items-center gap-3 min-w-0">
                    ${renderThumb(row)}
                    <button type="button" class="social-title-toggle min-w-0 text-left text-gray-100 hover:text-blue-300"
                      data-short="${esc(shortTitle(row.title))}" data-full="${esc(row.title || 'Untitled post')}" title="点击展开/收起完整名称">
                      <span class="block leading-snug">${esc(shortTitle(row.title))}</span>
                    </button>
                  </div>
                </td>
                <td class="px-3 py-2 border-b border-[#2d2d2d] text-gray-100 truncate" title="${esc(row.account || '')}">${esc(row.account || MISSING)}</td>
                ${metricCell(row, 'views')}
                ${metricCell(row, 'durationSeconds', fmtDuration)}
                ${metricCell(row, 'interaction')}
                ${metricCell(row, 'likeRate', fmtPercent)}
                ${metricCell(row, 'likes')}
                ${metricCell(row, 'comments')}
                <td class="px-3 py-2 text-right tabular-nums text-gray-500 border-b border-[#2d2d2d]">${MISSING}</td>
                ${metricCell(row, 'shares')}
                <td class="px-3 py-2 text-right tabular-nums text-gray-500 border-b border-[#2d2d2d]">${MISSING}</td>
                <td class="px-3 py-2 text-right tabular-nums text-gray-500 border-b border-[#2d2d2d]">${MISSING}</td>
                ${metricCell(row, 'completeVideo', fmtPercent)}
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderYoutubePlaceholder() {
    return `
      <div class="rounded-md border border-[#3f3f3f] bg-[#282828] py-14 text-center text-gray-400">
        YouTube 独立页面结构已预留，等待后续字段映射和表格实现。
      </div>
    `;
  }

  function bind(container) {
    container.querySelectorAll('.social-title-toggle').forEach(button => {
      button.addEventListener('click', () => {
        const expanded = button.getAttribute('data-expanded') === 'true';
        button.setAttribute('data-expanded', expanded ? 'false' : 'true');
        const span = button.querySelector('span');
        if (span) span.textContent = expanded ? button.getAttribute('data-short') || '' : button.getAttribute('data-full') || '';
      });
    });
  }

  window.SocialPlatformPages = {
    render({ rows, activePlatform = 'tiktok' }) {
      const tiktokRows = (rows || []).filter(row => row.platform === 'tiktok');
      return `
        <div class="space-y-3">
          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-2">
              <span class="text-xs text-gray-400">平台页面</span>
              <button class="h-8 rounded border border-blue-500 bg-blue-600/20 px-3 text-xs font-semibold text-blue-200">TikTok</button>
              <button class="h-8 rounded border border-[#4a4a4a] bg-[#303030] px-3 text-xs font-semibold text-gray-500 cursor-not-allowed" disabled>YouTube</button>
            </div>
            <div class="text-xs text-gray-500">缺失字段统一显示 ${MISSING}</div>
          </div>
          ${activePlatform === 'youtube' ? renderYoutubePlaceholder() : renderTikTokTable(tiktokRows)}
        </div>
      `;
    },
    bind,
  };
})();
