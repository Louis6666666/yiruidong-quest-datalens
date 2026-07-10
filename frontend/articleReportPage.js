(function () {
  if (typeof window === 'undefined') return;

  const API = '/api';
  const state = {
    initialized: false,
    posts: [],
    channels: [],
    loading: false,
    view: 'grid',
    platform: 'all',
    account: 'all',
    sortKey: 'published_at',
    page: 1,
    pageSize: 10,
    startDate: '',
    endDate: '',
    tiktokConfigured: false,
  };

  const platformButtons = [
    { key: 'all', label: '全部', icon: '全部' },
    { key: 'tiktok', label: 'TikTok', icon: '♪' },
    { key: 'youtube', label: 'YouTube', icon: '▶' },
  ];

  const sortOptions = [
    { key: 'published_at', label: '发布时间' },
    { key: 'views', label: '播放量' },
    { key: 'subscribers', label: '订阅数' },
    { key: 'engagement', label: '互动数' },
    { key: 'engagementRate', label: '互动率' },
    { key: 'apvRate', label: 'APV' },
    { key: 'retentionRate', label: '完播率' },
    { key: 'likes', label: '点赞数' },
    { key: 'shares', label: '分享数' },
    { key: 'comments', label: '评论数' },
    { key: 'updated_at', label: '更新日期' },
  ];

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function fmt(value) {
    const n = num(value);
    if (n >= 10000) return `${(n / 10000).toFixed(n >= 100000 ? 1 : 2).replace(/\.0$/, '')}万`;
    return Math.round(n).toLocaleString();
  }

  function pct(value) {
    if (value == null || value === '') return '-';
    const n = Number(value);
    return Number.isFinite(n) ? `${n.toFixed(2)}%` : '-';
  }

  function fmtOptional(value) {
    return value == null ? '-' : fmt(value);
  }

  function apvRate(avgViewDurationSec, durationSeconds) {
    const avg = Number(avgViewDurationSec);
    const duration = Number(durationSeconds);
    if (!Number.isFinite(avg) || !Number.isFinite(duration) || duration <= 0) return null;
    return avg / duration * 100;
  }

  function todayIso() {
    return new Date().toISOString().slice(0, 10);
  }

  function addDaysIso(dateString, delta) {
    const date = new Date(`${dateString}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + delta);
    return date.toISOString().slice(0, 10);
  }

  function relativeTime(dateString) {
    const ms = Date.parse(String(dateString || '').slice(0, 10) + 'T00:00:00Z');
    if (!Number.isFinite(ms)) return '-';
    const diffDays = Math.max(0, Math.floor((Date.now() - ms) / 86400000));
    if (diffDays === 0) return '今天';
    if (diffDays === 1) return '1 天前';
    if (diffDays < 7) return `${diffDays} 天前`;
    return String(dateString).slice(5, 10);
  }

  function normalizeVideo(video) {
    const views = num(video.views);
    const likes = Math.max(0, num(video.likes));
    const comments = Math.max(0, num(video.comments));
    const shares = Math.max(0, num(video.shares));
    const engagement = likes + comments + shares;
    const retentionRate = video.retention_rate == null ? null : Number(video.retention_rate);
    const subscribers = video.subscribers == null ? null : Number(video.subscribers);
    const avgViewDurationSec = video.avg_view_duration_sec == null ? null : Number(video.avg_view_duration_sec);
    const durationSeconds = video.duration_seconds == null ? null : Number(video.duration_seconds);
    const apv = apvRate(avgViewDurationSec, durationSeconds);
    return {
      id: video.id,
      platform: 'youtube',
      platformLabel: 'YouTube',
      title: video.title || 'Untitled post',
      account: video.channel || video.source_url || 'Unknown account',
      handle: handleFromSource(video),
      published_at: String(video.published_at || '').slice(0, 10),
      updated_at: video.updated_at || video.metric_date || '',
      thumbnail_url: video.thumbnail_url || '',
      url: video.url || '',
      views,
      likes,
      comments,
      shares,
      subscribers: Number.isFinite(subscribers) ? subscribers : null,
      avgViewDurationSec: Number.isFinite(avgViewDurationSec) ? avgViewDurationSec : null,
      durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
      apvRate: Number.isFinite(apv) ? apv : null,
      engagement,
      engagementRate: views ? engagement / views * 100 : null,
      retentionRate: Number.isFinite(retentionRate) ? retentionRate : null,
    };
  }

  function normalizeTikTokVideo(video) {
    const views = num(video.views);
    const likes = Math.max(0, num(video.likes));
    const comments = Math.max(0, num(video.comments));
    const shares = Math.max(0, num(video.shares));
    const engagement = likes + comments + shares;
    const retentionRate = video.retention_rate == null ? null : Number(video.retention_rate);
    const subscribers = video.subscribers == null ? null : Number(video.subscribers);
    const avgViewDurationSec = video.avg_view_duration_sec == null ? null : Number(video.avg_view_duration_sec);
    const durationSeconds = video.duration_seconds == null ? null : Number(video.duration_seconds);
    const apv = apvRate(avgViewDurationSec, durationSeconds);
    return {
      id: `tiktok-${video.id}`,
      rawId: video.id,
      platform: 'tiktok',
      platformLabel: 'TikTok',
      title: video.title || 'Untitled post',
      account: video.account || video.source_url || 'Unknown account',
      handle: handleFromTikTokSource(video),
      published_at: String(video.published_at || '').slice(0, 10),
      updated_at: video.updated_at || video.metric_date || '',
      thumbnail_url: video.thumbnail_url || '',
      url: video.url || '',
      views,
      likes,
      comments,
      shares,
      subscribers: Number.isFinite(subscribers) ? subscribers : null,
      avgViewDurationSec: Number.isFinite(avgViewDurationSec) ? avgViewDurationSec : null,
      durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
      apvRate: Number.isFinite(apv) ? apv : null,
      engagement,
      engagementRate: views ? engagement / views * 100 : null,
      retentionRate: Number.isFinite(retentionRate) ? retentionRate : null,
    };
  }

  function normalizeChannel(channel, platform = 'youtube') {
    return {
      id: channel.id,
      platform,
      display_name: channel.display_name || 'Unknown account',
      handle: channel.handle || '',
      video_count: num(channel.video_count),
      sync_status: channel.sync_status || 'idle',
      last_video_sync_at: channel.last_video_sync_at || '',
      latest_video_at: channel.latest_video_at || '',
      total_views: num(channel.total_views),
      oauth_connected_at: channel.oauth_connected_at || '',
    };
  }

  function handleFromSource(video) {
    const source = String(video.source_url || video.channel || '').trim();
    const match = source.match(/@([\w.-]+)/);
    if (match) return `@${match[1]}`;
    const channel = String(video.channel || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    return channel ? `@${channel}` : '@account';
  }

  function handleFromTikTokSource(video) {
    const source = String(video.source_url || video.url || video.account || '').trim();
    const match = source.match(/@([\w.-]+)/);
    if (match) return `@${match[1]}`;
    const account = String(video.account || '').trim();
    return account.startsWith('@') ? account : account ? `@${account.replace(/^@/, '')}` : '@account';
  }

  async function apiJson(url, options) {
    const res = await fetch(url, { credentials: 'same-origin', ...options });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) throw new Error(body.error || `HTTP ${res.status}`);
    return body;
  }

  async function loadPosts() {
    state.loading = true;
    render();
    const youtubeParams = new URLSearchParams();
    if (state.startDate) youtubeParams.set('startDate', state.startDate);
    if (state.endDate) youtubeParams.set('endDate', state.endDate);
    const youtubeVideosUrl = `${API}/youtube/videos${youtubeParams.toString() ? `?${youtubeParams.toString()}` : ''}`;
    try {
      const [videosBody, channelsBody, tiktokVideosBody, tiktokAccountsBody, tiktokStatusBody] = await Promise.all([
        apiJson(youtubeVideosUrl),
        apiJson(`${API}/youtube/channels`),
        apiJson(`${API}/tiktok/videos`).catch(() => ({ data: [] })),
        apiJson(`${API}/tiktok/accounts`).catch(() => ({ data: [] })),
        apiJson(`${API}/tiktok/oauth/status`).catch(() => ({ data: { configured: false } })),
      ]);
      const youtubePosts = Array.isArray(videosBody.data) ? videosBody.data.map(normalizeVideo) : [];
      const tiktokPosts = Array.isArray(tiktokVideosBody.data) ? tiktokVideosBody.data.map(normalizeTikTokVideo) : [];
      state.posts = [...youtubePosts, ...tiktokPosts];
      state.tiktokConfigured = Boolean(tiktokStatusBody.data && tiktokStatusBody.data.configured);
      const youtubeChannels = Array.isArray(channelsBody.data) ? channelsBody.data.map(row => normalizeChannel(row, 'youtube')) : [];
      const tiktokChannels = Array.isArray(tiktokAccountsBody.data) ? tiktokAccountsBody.data.map(row => normalizeChannel(row, 'tiktok')) : [];
      state.channels = [...youtubeChannels, ...tiktokChannels];
      if (!state.startDate && !state.endDate && state.posts.length) {
        const dates = state.posts
          .map(post => post.published_at)
          .filter(Boolean)
          .sort();
        state.startDate = dates[0] || '';
        state.endDate = dates[dates.length - 1] || todayIso();
        if (state.startDate || state.endDate) {
          await loadPosts();
          return;
        }
      }
    } finally {
      state.loading = false;
      render();
    }
  }

  function dateRangeLabel(posts = state.posts) {
    const dates = posts.map(post => post.published_at).filter(Boolean).sort();
    if (!dates.length) return '-';
    return `${dates[0]} - ${dates[dates.length - 1]}`;
  }

  function lastSyncLabel() {
    const dates = state.channels
      .map(channel => channel.last_video_sync_at)
      .filter(Boolean)
      .sort();
    if (!dates.length) return '-';
    return dates[dates.length - 1].replace('T', ' ').slice(0, 19);
  }

  function channelCoverage() {
    if (state.channels.length) return state.channels;
    const grouped = new Map();
    state.posts.forEach(post => {
      const row = grouped.get(post.account) || { display_name: post.account, handle: post.handle, video_count: 0, total_views: 0 };
      row.video_count += 1;
      row.total_views += post.views;
      grouped.set(post.account, row);
    });
    return Array.from(grouped.values());
  }

  function accountKey(post) {
    return `${post.platform}:${post.account}`;
  }

  function accountOptions() {
    const sourcePosts = state.platform === 'all'
      ? state.posts
      : state.posts.filter(post => post.platform === state.platform);
    const grouped = new Map();
    sourcePosts.forEach(post => {
      const key = accountKey(post);
      const row = grouped.get(key) || {
        key,
        platform: post.platform,
        account: post.account,
        handle: post.handle,
        count: 0,
        views: 0,
      };
      row.count += 1;
      row.views += post.views;
      grouped.set(key, row);
    });
    return Array.from(grouped.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.account.localeCompare(b.account);
    });
  }

  function filteredPosts() {
    const start = state.startDate || '0000-00-00';
    const end = state.endDate || '9999-99-99';
    return state.posts
      .filter(post => state.platform === 'all' || post.platform === state.platform)
      .filter(post => state.account === 'all' || accountKey(post) === state.account)
      .filter(post => !post.published_at || (post.published_at >= start && post.published_at <= end))
      .sort((a, b) => {
        if (state.sortKey === 'published_at') return String(b.published_at).localeCompare(String(a.published_at));
        if (state.sortKey === 'updated_at') return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
        return num(b[state.sortKey]) - num(a[state.sortKey]);
      });
  }

  function pagePosts() {
    const rows = filteredPosts();
    const start = (state.page - 1) * state.pageSize;
    return rows.slice(start, start + state.pageSize);
  }

  function currentRangeInfo() {
    const total = filteredPosts().length;
    if (!total) return { total, start: 0, end: 0 };
    const start = (state.page - 1) * state.pageSize + 1;
    const end = Math.min(total, state.page * state.pageSize);
    return { total, start, end };
  }

  function rankRangeLabel() {
    const info = currentRangeInfo();
    if (!info.total) return 'Top 0';
    return `Top ${info.start}-${info.end}`;
  }

  function renderShell() {
    const root = document.getElementById('article-report-root');
    if (!root) return;
    root.innerHTML = `
      <div class="min-h-[calc(100vh-124px)] bg-[#242424] text-gray-100">
        <div class="px-6 pt-3 flex items-center justify-between border-b border-[#333]">
          <div class="flex items-center gap-8 text-base font-semibold">
            <button class="article-module-tab text-blue-400 border-b-4 border-blue-500 pb-3" data-module="platform">平台报告</button>
            <button class="article-module-tab text-gray-200 pb-3" data-module="posts">帖文报告</button>
            <button class="article-module-tab text-gray-200 pb-3" data-module="competitor">竞品分析</button>
          </div>
          <div class="hidden lg:flex items-center gap-4">
            <div class="h-9 w-[320px] rounded-md bg-gradient-to-r from-amber-50 via-orange-100 to-pink-100 text-orange-600 text-xs font-bold flex items-center justify-center">周年大促 多充多送 · 6.1-6.30</div>
            <button class="w-9 h-9 rounded bg-[#343434] text-gray-300">⛶</button>
            <button class="w-9 h-9 rounded bg-[#343434] text-gray-300">♢</button>
            <div class="w-9 h-9 rounded-full bg-sky-600 flex items-center justify-center font-semibold">L</div>
            <div class="text-sm font-semibold">Louis Dong</div>
          </div>
        </div>

        <div class="px-6 py-3 flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <div>
              <h1 class="text-xl font-bold text-white">内容报告</h1>
              <div id="article-rank-label" class="text-xs text-gray-400 mt-1">自抓视频库 · 帖文内容 Top 1-10</div>
            </div>
            <div class="flex items-center gap-3">
              <button id="article-refresh" class="w-10 h-10 rounded bg-blue-600 hover:bg-blue-500 text-white text-lg" title="刷新自抓数据">↻</button>
              <button id="article-tiktok-add" class="h-10 rounded bg-[#111] hover:bg-[#222] border border-[#555] text-white text-xs px-3" title="新增 TikTok 官方 API 账号">TikTok+</button>
              <button id="article-tiktok-sync" class="h-10 rounded bg-[#111] hover:bg-[#222] border border-[#555] text-white text-xs px-3" title="同步已授权 TikTok 账号">同步 TikTok</button>
              <button id="article-upload" class="w-10 h-10 rounded bg-blue-600/90 text-white text-lg" title="导入占位">⇧</button>
              <button id="article-more" class="text-blue-400 text-sm">查看更多</button>
            </div>
          </div>

          <div id="article-summary"></div>

          <div class="flex flex-wrap items-center gap-2">
            <button class="article-platform px-3 h-9 rounded border text-sm" data-platform="all">全部</button>
            ${platformButtons.filter(p => p.key !== 'all').map(p => `
              <button class="article-platform w-10 h-9 rounded bg-[#4b4b4b] border border-[#565656] text-sm font-semibold ${p.disabled ? 'opacity-60 cursor-not-allowed' : ''}" data-platform="${p.key}" ${p.disabled ? 'disabled' : ''} title="${esc(p.label)}">${esc(p.icon)}</button>
            `).join('')}
            <div class="ml-auto flex items-center gap-2">
              <input id="article-start-date" type="date" class="bg-[#444] border border-[#555] rounded text-sm text-gray-100 px-3 py-2">
              <span class="text-gray-400">-</span>
              <input id="article-end-date" type="date" class="bg-[#444] border border-[#555] rounded text-sm text-gray-100 px-3 py-2">
              <div class="ml-2 bg-[#444] rounded p-1 flex">
                <button id="article-grid-view" class="w-9 h-8 rounded text-lg">▦</button>
                <button id="article-table-view" class="w-9 h-8 rounded text-lg">☷</button>
              </div>
            </div>
          </div>

          <div id="article-account-panel" class="flex flex-wrap items-center gap-2"></div>
          <div id="article-sort-panel"></div>

          <div id="article-status" class="text-xs text-gray-400 min-h-4"></div>
          <div id="article-content"></div>
          <div id="article-pagination" class="flex items-center justify-end gap-2 py-4"></div>
        </div>
      </div>
    `;

    document.getElementById('article-start-date')?.addEventListener('change', e => {
      state.startDate = e.target.value;
      state.page = 1;
      loadPosts().catch(err => {
        console.error(err);
        state.loading = false;
        render();
      });
    });
    document.getElementById('article-end-date')?.addEventListener('change', e => {
      state.endDate = e.target.value;
      state.page = 1;
      loadPosts().catch(err => {
        console.error(err);
        state.loading = false;
        render();
      });
    });
    document.getElementById('article-grid-view')?.addEventListener('click', () => {
      state.view = 'grid';
      render();
    });
    document.getElementById('article-table-view')?.addEventListener('click', () => {
      state.view = 'table';
      render();
    });
    document.getElementById('article-refresh')?.addEventListener('click', refreshSelfCollectedData);
    document.getElementById('article-tiktok-add')?.addEventListener('click', addTikTokAccount);
    document.getElementById('article-tiktok-sync')?.addEventListener('click', syncTikTokAccounts);
    document.getElementById('article-upload')?.addEventListener('click', () => {
      alert('导入功能待接入；当前页面数据来自本平台自抓接口。');
    });
    document.querySelectorAll('.article-platform').forEach(el => {
      el.addEventListener('click', () => {
        if (el.disabled) return;
        state.platform = el.getAttribute('data-platform') || 'all';
        state.account = 'all';
        state.page = 1;
        render();
      });
    });
  }

  async function refreshSelfCollectedData() {
    const status = document.getElementById('article-status');
    if (status) status.textContent = '正在通过本平台接口刷新自抓数据...';
    try {
      await apiJson(`${API}/youtube/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      await loadPosts();
    } catch (err) {
      if (status) status.textContent = `刷新失败：${err.message || err}`;
    }
  }

  async function addTikTokAccount() {
    const status = document.getElementById('article-status');
    if (!state.tiktokConfigured) {
      alert('TikTok OAuth 还没配置。需要先在 .env 设置 TIKTOK_CLIENT_KEY、TIKTOK_CLIENT_SECRET、TIKTOK_REDIRECT_URI，并在 TikTok Developer Portal 配同一个 Redirect URI。');
      return;
    }
    try {
      let account = state.channels.find(channel => channel.platform === 'tiktok');
      if (!account) {
        if (status) status.textContent = '正在创建默认 TikTok 账号记录...';
        const created = await apiJson(`${API}/tiktok/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            display_name: 'Lethal Animal VR',
            source_url: 'https://www.tiktok.com/@lethalanimalvr',
            handle: '@lethalanimalvr',
          }),
        });
        account = created.data;
      }
      if (!account || !account.id) {
        throw new Error('没有可授权的 TikTok 账号记录');
      }
      if (status) status.textContent = '正在跳转到 TikTok 授权页...';
      const started = await apiJson(`${API}/tiktok/accounts/${account.id}/oauth/start`);
      if (started.data && started.data.url) {
        window.location.assign(started.data.url);
        return;
      }
      throw new Error('后端没有返回 TikTok 授权链接');
    } catch (err) {
      if (status) status.textContent = `TikTok 授权启动失败：${err.message || err}`;
    }
  }

  async function syncTikTokAccounts() {
    const status = document.getElementById('article-status');
    const accounts = state.channels.filter(channel => channel.platform === 'tiktok' && channel.oauth_connected_at);
    if (!accounts.length) {
      alert('还没有已授权的 TikTok 账号。请先点 TikTok+ 创建并授权。');
      return;
    }
    try {
      let imported = 0;
      for (const account of accounts) {
        if (status) status.textContent = `正在同步 TikTok：${account.display_name}...`;
        const body = await apiJson(`${API}/tiktok/accounts/${account.id}/sync-videos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 50 }),
        });
        imported += Number(body.total || 0);
      }
      if (status) status.textContent = `TikTok 同步完成：${imported} 条视频。Display API 可写入播放、点赞、评论、分享；活跃数/3s/APV 等深度指标等待 Business API 或后台数据。`;
      await loadPosts();
    } catch (err) {
      if (status) status.textContent = `TikTok 同步失败：${err.message || err}`;
    }
  }

  function syncControls() {
    const start = document.getElementById('article-start-date');
    const end = document.getElementById('article-end-date');
    if (start) start.value = state.startDate;
    if (end) end.value = state.endDate;
    document.querySelectorAll('.article-platform').forEach(el => {
      const active = el.getAttribute('data-platform') === state.platform;
      el.classList.toggle('border-blue-500', active);
      el.classList.toggle('text-blue-300', active);
      el.classList.toggle('border-[#565656]', !active);
      el.classList.toggle('text-gray-200', !active);
    });
    const accountPanel = document.getElementById('article-account-panel');
    if (accountPanel) {
      const accounts = accountOptions();
      accountPanel.innerHTML = `
        <span class="text-xs text-gray-400 mr-1">账号</span>
        <button class="article-account h-8 rounded border px-3 text-xs" data-account="all">全部账号</button>
        ${accounts.map(account => `
          <button class="article-account h-8 rounded border px-3 text-xs max-w-[220px]" data-account="${esc(account.key)}" title="${esc(account.account)} · ${fmt(account.count)} 条 · ${fmt(account.views)} 播放">
            <span class="font-semibold">${account.platform === 'youtube' ? '▶' : '♪'} ${esc(account.account)}</span>
            <span class="text-gray-400 ml-1">${fmt(account.count)}</span>
          </button>
        `).join('')}
      `;
      accountPanel.querySelectorAll('.article-account').forEach(el => {
        const active = el.getAttribute('data-account') === state.account;
        el.classList.toggle('border-blue-500', active);
        el.classList.toggle('bg-blue-600/20', active);
        el.classList.toggle('text-blue-200', active);
        el.classList.toggle('border-[#4a4a4a]', !active);
        el.classList.toggle('bg-[#303030]', !active);
        el.classList.toggle('text-gray-200', !active);
        el.addEventListener('click', () => {
          state.account = el.getAttribute('data-account') || 'all';
          state.page = 1;
          render();
        });
      });
    }
    renderSortPanel();
    const grid = document.getElementById('article-grid-view');
    const table = document.getElementById('article-table-view');
    if (grid) grid.className = `w-9 h-8 rounded text-lg ${state.view === 'grid' ? 'bg-[#555] text-blue-400' : 'text-gray-300'}`;
    if (table) table.className = `w-9 h-8 rounded text-lg ${state.view === 'table' ? 'bg-[#555] text-blue-400' : 'text-gray-300'}`;
  }

  function renderSortPanel() {
    const host = document.getElementById('article-sort-panel');
    if (!host) return;
    host.innerHTML = `
      <div class="rounded-md border border-[#3f3f3f] bg-[#2b2b2b] px-4 py-3">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs text-gray-400 mr-1">排序方式</span>
          ${sortOptions.map(option => `
            <button
              type="button"
              class="article-sort-option h-8 rounded border px-3 text-xs"
              data-sort="${esc(option.key)}"
            >${esc(option.label)}</button>
          `).join('')}
        </div>
      </div>
    `;
    host.querySelectorAll('.article-sort-option').forEach(el => {
      const active = el.getAttribute('data-sort') === state.sortKey;
      el.classList.toggle('border-blue-500', active);
      el.classList.toggle('bg-blue-600/20', active);
      el.classList.toggle('text-blue-200', active);
      el.classList.toggle('border-[#4a4a4a]', !active);
      el.classList.toggle('bg-[#303030]', !active);
      el.classList.toggle('text-gray-200', !active);
      el.addEventListener('click', () => {
        state.sortKey = el.getAttribute('data-sort') || 'published_at';
        state.page = 1;
        render();
      });
    });
  }

  function renderSummary() {
    const host = document.getElementById('article-summary');
    if (!host) return;
    const rows = filteredPosts();
    const views = rows.reduce((sum, post) => sum + post.views, 0);
    const engagement = rows.reduce((sum, post) => sum + post.engagement, 0);
    const channels = channelCoverage();
    host.innerHTML = `
      <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
        <div class="rounded-md border border-[#3f3f3f] bg-[#2b2b2b] px-4 py-3">
          <div class="text-xs text-gray-400">视频总数</div>
          <div class="text-2xl font-semibold text-white mt-1">${fmt(state.posts.length)}</div>
        </div>
        <div class="rounded-md border border-[#3f3f3f] bg-[#2b2b2b] px-4 py-3">
          <div class="text-xs text-gray-400">账号数</div>
          <div class="text-2xl font-semibold text-white mt-1">${fmt(channels.length)}</div>
        </div>
        <div class="rounded-md border border-[#3f3f3f] bg-[#2b2b2b] px-4 py-3">
          <div class="text-xs text-gray-400">当前筛选曝光</div>
          <div class="text-2xl font-semibold text-blue-300 mt-1">${fmt(views)}</div>
        </div>
        <div class="rounded-md border border-[#3f3f3f] bg-[#2b2b2b] px-4 py-3">
          <div class="text-xs text-gray-400">当前筛选互动</div>
          <div class="text-2xl font-semibold text-orange-300 mt-1">${fmt(engagement)}</div>
        </div>
      </div>
      <div class="rounded-md border border-[#3f3f3f] bg-[#2b2b2b] px-4 py-3 mt-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="text-xs text-gray-400">
            覆盖日期 <span class="text-gray-200">${esc(dateRangeLabel())}</span>
            <span class="mx-2 text-gray-600">|</span>
            最近同步 <span class="text-gray-200">${esc(lastSyncLabel())}</span>
          </div>
          <div class="flex flex-wrap gap-2">
            ${channels.map(channel => `
              <span class="inline-flex items-center gap-2 rounded border border-[#454545] bg-[#333] px-3 py-1 text-xs text-gray-200">
                <span class="font-semibold">${esc(channel.display_name)}</span>
                <span class="text-gray-400">${fmt(channel.video_count)} 条</span>
              </span>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  function platformBadge(post) {
    const isTikTok = post.platform === 'tiktok';
    const bg = isTikTok ? 'bg-black' : 'bg-red-600';
    const icon = isTikTok ? '♪' : '▶';
    return `<span class="absolute -right-1 -bottom-1 w-5 h-5 rounded-full ${bg} border-2 border-[#262626] text-white text-[10px] flex items-center justify-center">${icon}</span>`;
  }

  function metricCell(icon, colorClass, value, label) {
    return `
      <span class="min-w-0 h-11 flex flex-col items-center justify-center gap-0.5 text-center" title="${esc(label)}: ${esc(value)}">
        <span class="${colorClass} text-[13px] leading-none shrink-0">${esc(icon)}</span>
        <span class="w-full min-w-0 truncate text-[11px] leading-tight tabular-nums text-gray-200">${esc(value)}</span>
      </span>
    `;
  }

  function renderCard(post) {
    return `
      <article class="rounded-lg border border-[#4a4a4a] bg-[#282828] overflow-hidden shadow-sm">
        <div class="relative aspect-[16/11] bg-[#151515]">
          ${post.thumbnail_url
            ? `<img src="${esc(post.thumbnail_url)}" alt="${esc(post.title)}" class="w-full h-full object-cover opacity-75">`
            : `<div class="w-full h-full bg-gradient-to-br from-gray-700 to-gray-900"></div>`}
          <div class="absolute inset-0 flex items-center justify-center">
            <div class="w-11 h-11 rounded-full bg-black/35 border border-white/50 flex items-center justify-center text-white">▷</div>
          </div>
        </div>
        <div class="p-4">
          <div class="flex items-start justify-between gap-3">
            <div class="flex items-center gap-2 min-w-0">
              <div class="relative w-10 h-10 rounded-full bg-gradient-to-br from-fuchsia-500 to-blue-600 shrink-0">
                ${platformBadge(post)}
              </div>
              <div class="min-w-0">
                <div class="text-sm font-semibold text-white truncate">${esc(post.account)}</div>
                <div class="text-xs text-gray-400 truncate">${esc(post.handle)}</div>
              </div>
            </div>
            ${post.url ? `<a href="${esc(post.url)}" target="_blank" rel="noopener" class="text-blue-400 text-lg leading-none">↗</a>` : ''}
          </div>
          <div class="mt-3 min-h-[32px] text-xs text-gray-300 line-clamp-2">${esc(post.title)}</div>
          <div class="text-right text-xs text-gray-400 mt-2">${esc(relativeTime(post.published_at))}</div>
          <div class="border-t border-[#333] mt-3 pt-3 grid grid-cols-6 gap-1">
            ${metricCell('⊙', 'text-red-400', fmt(post.views), '播放量')}
            ${metricCell('＋', 'text-purple-400', fmtOptional(post.subscribers), '订阅数')}
            ${metricCell('↕', 'text-blue-400', fmt(post.engagement), '互动数')}
            ${metricCell('⌁', 'text-orange-400', pct(post.engagementRate), '互动率')}
            ${metricCell('A', 'text-cyan-300', pct(post.apvRate), 'APV')}
            ${metricCell('✓', 'text-green-400', pct(post.retentionRate), '完播率')}
          </div>
        </div>
      </article>
    `;
  }

  function renderGrid() {
    const rows = pagePosts();
    if (!rows.length) return emptyState();
    return `<div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">${rows.map(renderCard).join('')}</div>`;
  }

  function renderTable() {
    const rows = pagePosts();
    if (!rows.length) return emptyState();
    return `
      <div class="rounded-lg border border-[#3f3f3f] overflow-hidden bg-[#191919]">
        <table class="w-full text-sm">
          <thead class="bg-[#343434] text-gray-200">
            <tr>
              <th class="w-12 py-3 px-3 text-left"><input type="checkbox"></th>
              <th class="py-3 px-3 text-left min-w-[300px]">视频信息</th>
              <th class="py-3 px-3 text-left">账号</th>
              <th class="py-3 px-3 text-right">播放量</th>
              <th class="py-3 px-3 text-right">订阅数</th>
              <th class="py-3 px-3 text-right">互动数</th>
              <th class="py-3 px-3 text-right">互动率</th>
              <th class="py-3 px-3 text-right">APV</th>
              <th class="py-3 px-3 text-right">完播率</th>
              <th class="py-3 px-3 text-right">点赞数</th>
              <th class="py-3 px-3 text-right">分享数</th>
              <th class="py-3 px-3 text-right">评论数</th>
              <th class="py-3 px-3 text-right">更新日期</th>
              <th class="py-3 px-3 text-center">操作</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(post => `
              <tr class="border-t border-[#2e2e2e] hover:bg-[#242424]">
                <td class="py-3 px-3"><input type="checkbox"></td>
                <td class="py-3 px-3">
                  <div class="flex items-center gap-3">
                    <div class="relative w-[70px] h-[70px] rounded overflow-hidden bg-[#111] shrink-0">
                      ${post.thumbnail_url ? `<img src="${esc(post.thumbnail_url)}" class="w-full h-full object-cover opacity-80" alt="">` : ''}
                      <div class="absolute inset-0 flex items-center justify-center text-white">▷</div>
                    </div>
                    <div class="min-w-0">
                      <div class="text-gray-100 line-clamp-2 max-w-[260px]">${esc(post.title)}</div>
                      <div class="text-xs text-gray-400 mt-1">${esc(relativeTime(post.published_at))} ${post.url ? `<a href="${esc(post.url)}" target="_blank" rel="noopener" class="text-blue-400 ml-2">↗</a>` : ''}</div>
                    </div>
                  </div>
                </td>
                <td class="py-3 px-3">
                  <div class="flex items-center gap-2">
                    <div class="relative w-9 h-9 rounded-full bg-gradient-to-br from-fuchsia-500 to-blue-600">${platformBadge(post)}</div>
                    <div><div class="font-semibold text-gray-100">${esc(post.account)}</div><div class="text-xs text-gray-400">${esc(post.handle)}</div></div>
                  </div>
                </td>
                <td class="py-3 px-3 text-right text-blue-400">${fmt(post.views)}</td>
                <td class="py-3 px-3 text-right text-purple-300">${fmtOptional(post.subscribers)}</td>
                <td class="py-3 px-3 text-right">${fmt(post.engagement)}</td>
                <td class="py-3 px-3 text-right">${pct(post.engagementRate)}</td>
                <td class="py-3 px-3 text-right text-cyan-300">${pct(post.apvRate)}</td>
                <td class="py-3 px-3 text-right text-green-300">${pct(post.retentionRate)}</td>
                <td class="py-3 px-3 text-right">${fmt(post.likes)}</td>
                <td class="py-3 px-3 text-right">${fmt(post.shares)}</td>
                <td class="py-3 px-3 text-right">${fmt(post.comments)}</td>
                <td class="py-3 px-3 text-right text-gray-400">${esc(post.updated_at ? relativeTime(post.updated_at) : '-')}</td>
                <td class="py-3 px-3 text-center text-red-400">⌫</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function emptyState() {
    return `<div class="rounded-lg border border-[#3f3f3f] bg-[#282828] py-16 text-center text-gray-400">没有匹配的自抓帖文数据。</div>`;
  }

  function renderPagination() {
    const host = document.getElementById('article-pagination');
    if (!host) return;
    const total = filteredPosts().length;
    const pages = Math.max(1, Math.ceil(total / state.pageSize));
    state.page = Math.min(state.page, pages);
    const firstPage = Math.max(1, Math.min(state.page - 2, pages - 4));
    const lastPage = Math.min(pages, firstPage + 4);
    const visiblePages = Array.from({ length: lastPage - firstPage + 1 }, (_, i) => firstPage + i);
    host.innerHTML = `
      <span class="text-sm text-gray-300 mr-2">共 ${fmt(total)} 条 · ${esc(rankRangeLabel())}</span>
      <button class="article-page w-9 h-9 rounded ${state.page <= 1 ? 'bg-[#2f2f2f] text-gray-600 cursor-not-allowed' : 'bg-[#3a3a3a] text-gray-300'}" data-page="${state.page - 1}" ${state.page <= 1 ? 'disabled' : ''}>‹</button>
      ${firstPage > 1 ? `<button class="article-page w-9 h-9 rounded bg-[#3a3a3a] text-gray-400" data-page="1">1</button><span class="text-gray-500 px-1">...</span>` : ''}
      ${visiblePages.map(page => `
        <button class="article-page w-9 h-9 rounded ${state.page === page ? 'bg-white text-gray-900' : 'bg-[#3a3a3a] text-gray-400'}" data-page="${page}">${page}</button>
      `).join('')}
      ${lastPage < pages ? `<span class="text-gray-500 px-1">...</span><button class="article-page w-9 h-9 rounded bg-[#3a3a3a] text-gray-400" data-page="${pages}">${pages}</button>` : ''}
      <button class="article-page w-9 h-9 rounded ${state.page >= pages ? 'bg-[#2f2f2f] text-gray-600 cursor-not-allowed' : 'bg-[#3a3a3a] text-gray-300'}" data-page="${state.page + 1}" ${state.page >= pages ? 'disabled' : ''}>›</button>
      <select id="article-page-size" class="bg-[#3a3a3a] border border-[#4a4a4a] rounded text-sm text-gray-200 px-2 h-9">
        <option value="10">10</option>
        <option value="20">20</option>
      </select>
    `;
    host.querySelectorAll('.article-page').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        state.page = Number(btn.getAttribute('data-page')) || 1;
        render();
      });
    });
    const size = document.getElementById('article-page-size');
    if (size) {
      size.value = String(state.pageSize);
      size.addEventListener('change', e => {
        state.pageSize = Number(e.target.value) || 10;
        state.page = 1;
        render();
      });
    }
  }

  function render() {
    if (!state.initialized) return;
    syncControls();
    const content = document.getElementById('article-content');
    const status = document.getElementById('article-status');
    const rankLabel = document.getElementById('article-rank-label');
    if (rankLabel) rankLabel.textContent = `自抓视频库 · 帖文内容 ${rankRangeLabel()}`;
    if (status) {
      status.textContent = state.loading
        ? '正在读取本平台自抓数据...'
        : `数据源：本平台自抓接口 · ${fmt(filteredPosts().length)} 条匹配内容 · 当前 ${rankRangeLabel()}`;
    }
    renderSummary();
    if (content) content.innerHTML = state.view === 'grid' ? renderGrid() : renderTable();
    renderPagination();
  }

  window.ArticleReportPage = {
    activate() {
      if (!state.initialized) {
        renderShell();
        state.initialized = true;
        render();
        loadPosts().catch(err => {
          state.loading = false;
          const status = document.getElementById('article-status');
          if (status) status.textContent = `读取失败：${err.message || err}`;
          render();
        });
        return;
      }
      render();
    },
  };
})();
