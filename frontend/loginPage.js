/**
 * loginPage.js — full-screen login overlay rendered when /api/users/me 401s.
 *
 * Strict mode (per 2026-05-08 design): every dashboard interaction requires
 * an authenticated session. The overlay covers the dashboard until the user
 * logs in; on success the page reloads so the dashboard's normal init runs
 * with `req.user` populated and the role-gating helpers can hide / show
 * the right controls.
 *
 * No bundler — exposes `LoginPage` on `window` for the inline script in
 * index.html to call. Tailwind classes match the rest of the app.
 */

(function () {
  'use strict';

  function buildOverlay() {
    if (document.getElementById('login-overlay')) return;
    const overlay = document.createElement('div');
    overlay.id = 'login-overlay';
    overlay.className = 'fixed inset-0 z-50 flex items-center justify-center bg-gray-950/95';
    overlay.innerHTML = `
      <div class="bg-gray-900 border border-gray-800 rounded-2xl shadow-xl p-8 w-full max-w-sm">
        <div class="mb-6">
          <h1 class="text-xl font-semibold text-white">Quest DataLens</h1>
          <p class="text-xs text-gray-500 mt-1">登录以继续</p>
        </div>
        <form id="login-form" class="space-y-3">
          <div>
            <label class="text-xs text-gray-500" for="login-email">Email</label>
            <input id="login-email" name="email" type="email" autocomplete="username" required
              class="w-full mt-1 bg-gray-800 border border-gray-700 text-gray-100 text-sm rounded px-3 py-2 focus:outline-none focus:border-blue-500" />
          </div>
          <div>
            <label class="text-xs text-gray-500" for="login-password">Password</label>
            <input id="login-password" name="password" type="password" autocomplete="current-password" required minlength="8"
              class="w-full mt-1 bg-gray-800 border border-gray-700 text-gray-100 text-sm rounded px-3 py-2 focus:outline-none focus:border-blue-500" />
          </div>
          <div id="login-error" class="text-xs text-red-400 hidden"></div>
          <button type="submit" id="login-submit"
            class="w-full bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded py-2 transition-all">
            登录
          </button>
          <p class="text-xs text-gray-600 text-center mt-2">
            没有账号？请联系管理员添加。
          </p>
        </form>
      </div>
    `;
    document.body.appendChild(overlay);

    const form = overlay.querySelector('#login-form');
    const errorEl = overlay.querySelector('#login-error');
    const submitBtn = overlay.querySelector('#login-submit');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorEl.classList.add('hidden');
      submitBtn.disabled = true;
      submitBtn.textContent = '登录中…';
      const email = form.querySelector('#login-email').value.trim();
      const password = form.querySelector('#login-password').value;
      try {
        const res = await fetch('/api/users/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ email, password }),
        });
        if (res.status === 429) {
          showError('登录尝试次数过多，请稍后再试');
          return;
        }
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.ok) {
          showError(body.error || '登录失败');
          return;
        }
        // Reload so /api/users/me runs with the new session and the dashboard
        // initializes with role-gated UI in place. The cookie was set by the
        // server, no need to touch it client-side.
        window.location.reload();
      } catch (err) {
        showError(`网络错误: ${err && err.message ? err.message : err}`);
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = '登录';
      }
    });

    function showError(msg) {
      errorEl.textContent = msg;
      errorEl.classList.remove('hidden');
    }
  }

  function dismissOverlay() {
    const el = document.getElementById('login-overlay');
    if (el) el.remove();
  }

  window.LoginPage = { show: buildOverlay, hide: dismissOverlay };
})();
