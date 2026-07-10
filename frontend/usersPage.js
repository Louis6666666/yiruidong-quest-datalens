/**
 * usersPage.js — admin-only user-management modal.
 *
 * Rendered into a Tailwind modal on top of the dashboard when the admin
 * clicks the "用户管理" entry in the user menu. Lists all accounts, lets
 * the admin create new ones, change roles, deactivate, and reset passwords.
 *
 * Activation guard: the inline index.html script only attaches the click
 * handler if the current user is admin. As an extra defense the API
 * already 403s non-admin callers, so even an injected click does nothing.
 */

(function () {
  'use strict';

  const ROLES = ['viewer', 'operator', 'admin'];

  function managementBody() {
    return `
      <div class="flex items-center justify-between p-4 border-b border-gray-800">
        <div class="flex items-center gap-3">
          <h2 class="text-lg font-semibold text-white">用户管理</h2>
          <div class="flex rounded overflow-hidden text-xs">
            <button data-tab="users" class="users-tab px-3 py-1 bg-blue-600 text-white">用户</button>
            <button data-tab="events" class="users-tab px-3 py-1 bg-gray-800 text-gray-300 hover:bg-gray-700">最近活动</button>
          </div>
        </div>
        <button id="users-close" class="text-gray-400 hover:text-white text-xl leading-none">×</button>
      </div>
      <div id="users-tab-pane" class="p-4 space-y-4">
        <section>
          <h3 class="text-sm font-semibold text-gray-300 mb-2">现有用户</h3>
          <div id="users-list" class="overflow-x-auto"></div>
        </section>
        <section>
          <h3 class="text-sm font-semibold text-gray-300 mb-2">添加新用户</h3>
          <form id="users-create" class="grid grid-cols-2 md:grid-cols-5 gap-2 items-end text-xs">
            <div>
              <label class="text-gray-500 block mb-1">Email</label>
              <input name="email" type="email" required class="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100">
            </div>
            <div>
              <label class="text-gray-500 block mb-1">Password (8+)</label>
              <input name="password" type="password" required minlength="8" class="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100">
            </div>
            <div>
              <label class="text-gray-500 block mb-1">Role</label>
              <select name="role" required class="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100">
                ${ROLES.map(r => `<option value="${r}">${r}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="text-gray-500 block mb-1">Display name</label>
              <input name="display_name" type="text" class="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100">
            </div>
            <div>
              <button type="submit" class="w-full bg-blue-600 hover:bg-blue-700 text-white rounded px-2 py-1 font-semibold">添加</button>
            </div>
          </form>
          <div id="users-create-error" class="text-xs text-red-400 mt-2 hidden"></div>
        </section>
      </div>
      <div id="events-tab-pane" class="p-4 hidden">
        <h3 class="text-sm font-semibold text-gray-300 mb-2">最近 100 条活动</h3>
        <div id="events-list" class="overflow-x-auto"></div>
      </div>
    `;
  }

  function wireShell(root, closeHandler) {
    const close = root.querySelector('#users-close');
    if (close) {
      if (closeHandler) close.addEventListener('click', closeHandler);
      else close.classList.add('hidden');
    }
    root.querySelector('#users-create')?.addEventListener('submit', handleCreate);
    root.querySelectorAll('.users-tab').forEach(b => b.addEventListener('click', () => switchTab(b.getAttribute('data-tab'))));
  }

  function modalShell() {
    let modal = document.getElementById('users-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'users-modal';
    modal.className = 'fixed inset-0 z-40 flex items-start justify-center pt-16 bg-gray-950/80';
    modal.innerHTML = `
      <div class="bg-gray-900 border border-gray-800 rounded-2xl shadow-xl w-full max-w-4xl max-h-[85vh] overflow-y-auto">
        ${managementBody()}
      </div>
    `;
    document.body.appendChild(modal);
    wireShell(modal, () => modal.classList.add('hidden'));
    return modal;
  }

  function inlineShell() {
    const host = document.getElementById('users-page-root');
    if (!host) return null;
    host.innerHTML = `
      <div class="px-6 py-4">
        <div class="bg-gray-900/40 border border-gray-800 rounded-lg overflow-hidden">
          ${managementBody()}
        </div>
      </div>
    `;
    wireShell(host, null);
    return host;
  }

  function switchTab(name) {
    document.querySelectorAll('.users-tab').forEach(b => {
      const active = b.getAttribute('data-tab') === name;
      b.className = `users-tab px-3 py-1 ${active ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}`;
    });
    document.getElementById('users-tab-pane').classList.toggle('hidden', name !== 'users');
    document.getElementById('events-tab-pane').classList.toggle('hidden', name !== 'events');
    if (name === 'events') renderEventsList();
    if (name === 'users') renderUsersList();
  }

  async function renderEventsList() {
    const host = document.getElementById('events-list');
    host.innerHTML = `<div class="text-xs text-gray-500 py-3">loading…</div>`;
    let events;
    try {
      const res = await fetch('/api/users/events?limit=100', { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`http ${res.status}`);
      const body = await res.json();
      events = body.data || [];
    } catch (err) {
      host.innerHTML = `<div class="text-xs text-red-400 py-3">load error: ${escapeHtml(err.message)}</div>`;
      return;
    }
    if (!events.length) {
      host.innerHTML = `<div class="text-xs text-gray-500 py-3">尚无活动记录</div>`;
      return;
    }
    host.innerHTML = `
      <table class="w-full text-xs text-gray-300">
        <thead><tr class="border-b border-gray-800 text-gray-500">
          <th class="text-left py-1 pr-2">Time (UTC)</th>
          <th class="text-left py-1 pr-2">Event</th>
          <th class="text-left py-1 pr-2">Actor</th>
          <th class="text-left py-1 pr-2">Target</th>
          <th class="text-left py-1 pr-2">IP</th>
          <th class="text-left py-1 pr-2">Detail</th>
        </tr></thead>
        <tbody>
          ${events.map(e => `
            <tr class="border-b border-gray-900/60">
              <td class="py-1 pr-2 text-gray-500 whitespace-nowrap">${escapeHtml(e.created_at)}</td>
              <td class="py-1 pr-2">${eventTypeBadge(e.event_type)}</td>
              <td class="py-1 pr-2 text-gray-400">${e.actor_id ?? '—'}</td>
              <td class="py-1 pr-2 text-gray-400">${e.target_user_id ?? '—'}</td>
              <td class="py-1 pr-2 text-gray-500">${escapeHtml(e.ip || '—')}</td>
              <td class="py-1 pr-2 text-gray-500">${escapeHtml(e.detail || '')}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  function eventTypeBadge(type) {
    const colors = {
      login_success: 'text-green-400',
      login_fail:    'text-red-400',
      logout:        'text-gray-400',
      password_change: 'text-yellow-400',
      role_change:   'text-blue-400',
      user_created:  'text-cyan-400',
      activate:      'text-green-400',
      deactivate:    'text-orange-400',
      sessions_revoked: 'text-yellow-400',
    };
    const cls = colors[type] || 'text-gray-300';
    return `<span class="${cls}">${escapeHtml(type)}</span>`;
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function fetchUsers() {
    const res = await fetch('/api/users', { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const body = await res.json();
    return body.data || [];
  }

  async function renderUsersList() {
    const host = document.getElementById('users-list');
    host.innerHTML = `<div class="text-xs text-gray-500 py-3">loading…</div>`;
    let users;
    try {
      users = await fetchUsers();
    } catch (err) {
      host.innerHTML = `<div class="text-xs text-red-400 py-3">load error: ${escapeHtml(err.message)}</div>`;
      return;
    }
    host.innerHTML = `
      <table class="w-full text-xs text-gray-300">
        <thead><tr class="border-b border-gray-800 text-gray-500">
          <th class="text-left py-1 pr-2">ID</th>
          <th class="text-left py-1 pr-2">Email</th>
          <th class="text-left py-1 pr-2">Role</th>
          <th class="text-left py-1 pr-2">Active</th>
          <th class="text-left py-1 pr-2">Last login</th>
          <th class="text-left py-1 pr-2">Actions</th>
        </tr></thead>
        <tbody>
          ${users.map(u => `
            <tr class="border-b border-gray-900/60" data-uid="${u.id}">
              <td class="py-1 pr-2 text-gray-500">${u.id}</td>
              <td class="py-1 pr-2"></td>
              <td class="py-1 pr-2">
                <select data-action="role" class="bg-gray-800 border border-gray-700 text-gray-100 rounded px-1 py-0.5">
                  ${ROLES.map(r => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r}</option>`).join('')}
                </select>
              </td>
              <td class="py-1 pr-2">${u.is_active ? '✅' : '❌'}</td>
              <td class="py-1 pr-2 text-gray-500">${escapeHtml(u.last_login_at || '—')}</td>
              <td class="py-1 pr-2 space-x-1">
                <button data-action="reset-password" class="bg-gray-700 hover:bg-gray-600 rounded px-2 py-0.5">改密</button>
                ${u.is_active
                  ? `<button data-action="delete" class="bg-red-700 hover:bg-red-600 rounded px-2 py-0.5">删除</button>`
                  : `<button data-action="activate" class="bg-green-700 hover:bg-green-600 rounded px-2 py-0.5">启用</button>`}
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    // Inject email + display name via textContent (HTML-safe).
    users.forEach(u => {
      const row = host.querySelector(`tr[data-uid="${u.id}"]`);
      if (!row) return;
      const td = row.children[1];
      td.textContent = u.display_name ? `${u.email} (${u.display_name})` : u.email;
    });
    host.querySelectorAll('tr[data-uid]').forEach(row => {
      const id = Number(row.getAttribute('data-uid'));
      row.querySelector('select[data-action="role"]').addEventListener('change', e =>
        patchUser(id, { role: e.target.value }));
      row.querySelector('button[data-action="reset-password"]')?.addEventListener('click', () =>
        promptReset(id));
      row.querySelector('button[data-action="delete"]')?.addEventListener('click', () =>
        deleteUser(id));
      row.querySelector('button[data-action="activate"]')?.addEventListener('click', () =>
        patchUser(id, { is_active: true }));
    });
  }

  async function deleteUser(id) {
    if (!confirm('删除后该用户会立即退出，并且不能再登录。确定删除？')) return;
    try {
      const res = await fetch(`/api/users/${id}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        alert('删除失败: ' + (json.error || res.status));
        return;
      }
      await renderUsersList();
    } catch (err) {
      alert('网络错误: ' + err.message);
    }
  }

  async function patchUser(id, body) {
    try {
      const res = await fetch(`/api/users/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        alert('更新失败: ' + (json.error || res.status));
        return;
      }
      await renderUsersList();
    } catch (err) {
      alert('网络错误: ' + err.message);
    }
  }

  function promptReset(id) {
    const next = prompt('新密码（至少 8 位）');
    if (!next) return;
    if (next.length < 8) { alert('密码至少 8 位'); return; }
    patchUser(id, { password: next });
  }

  async function handleCreate(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const errorEl = document.getElementById('users-create-error');
    errorEl.classList.add('hidden');
    const data = Object.fromEntries(new FormData(form));
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(data),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        errorEl.textContent = json.error || '添加失败';
        errorEl.classList.remove('hidden');
        return;
      }
      form.reset();
      await renderUsersList();
    } catch (err) {
      errorEl.textContent = '网络错误: ' + err.message;
      errorEl.classList.remove('hidden');
    }
  }

  function open() {
    const modal = modalShell();
    modal.classList.remove('hidden');
    renderUsersList();
  }

  function renderInline() {
    if (!inlineShell()) return;
    switchTab('users');
  }

  window.UsersPage = { open, renderInline };
})();
