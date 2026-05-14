/**
 * Headless probe: load the dashboard with an injected admin session cookie,
 * capture console messages, page errors, and failing network requests, then
 * dump everything and exit. Isolated profile (own user-data-dir) so we don't
 * clash with the long-lived scrape Chromium.
 */
import { chromium } from 'playwright';
import Database from 'better-sqlite3';
import path from 'path';

const DB = path.resolve(__dirname, '../data/datalens.sqlite');
const BASE_URL = 'http://localhost:4001';

async function main() {
  const db = new Database(DB, { readonly: true });
  const row = db.prepare(
    `SELECT token FROM user_sessions WHERE user_id=1 AND expires_at > datetime('now') ORDER BY created_at DESC LIMIT 1`,
  ).get() as { token: string } | undefined;
  if (!row) {
    console.error('no valid admin session in DB — abort');
    process.exit(1);
  }
  const token = row.token;
  const useCookie = process.env.PROBE_NO_COOKIE !== '1';
  console.log(`[probe] cookie=${useCookie ? 'admin token ' + token.slice(0, 12) + '…' : 'NONE (simulating logged-out browser)'}`);

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
  });
  const context = await browser.newContext();
  if (useCookie) {
    await context.addCookies([
      {
        name: 'qd_session',
        value: token,
        domain: 'localhost',
        path: '/',
        httpOnly: true,
        secure: false,
        sameSite: 'Strict',
      },
    ]);
  }
  const page = await context.newPage();

  const consoleMsgs: string[] = [];
  const pageErrors: string[] = [];
  const failedReqs: string[] = [];
  const responses: Array<{ url: string; status: number }> = [];

  page.on('console', m => consoleMsgs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', e => pageErrors.push(e.message + '\n' + (e.stack ?? '')));
  page.on('requestfailed', r => failedReqs.push(`${r.method()} ${r.url()} — ${r.failure()?.errorText}`));
  page.on('response', r => {
    if (r.url().includes('/api/') || r.url() === BASE_URL + '/') {
      responses.push({ url: r.url(), status: r.status() });
    }
  });

  // Force a 304 by intercepting /api/users/me and injecting If-None-Match
  // with the ETag the server is currently issuing — simulates what a returning
  // browser does on its second visit.
  await page.route('**/api/users/me', async (route, req) => {
    const headers = { ...req.headers(), 'if-none-match': 'W/"a8-l++juHYNU+Yx1pgHCZL/un7viZg"' };
    await route.continue({ headers });
  });

  console.log('[probe] navigating to', BASE_URL, '(with forced If-None-Match)');
  await page.goto(BASE_URL, { waitUntil: 'networkidle', timeout: 30_000 });
  await page.waitForTimeout(3000);

  const syncText = await page.evaluate(() => document.getElementById('sync-time')?.textContent ?? '(no sync-time)');
  const productName = await page.evaluate(() => document.getElementById('product-name')?.textContent ?? '(no product-name)');
  const visiblePanel = await page.evaluate(() => {
    const panels = ['overview','funnel','revenue','engagement','addon'];
    for (const p of panels) {
      const el = document.getElementById('panel-' + p);
      if (el && !el.classList.contains('hidden')) return p;
    }
    return '(none visible)';
  });

  const loginOverlayPresent = await page.evaluate(() => !!document.getElementById('login-overlay'));

  console.log('\n=== STATE ===');
  console.log('sync-time text   :', syncText);
  console.log('product-name     :', productName);
  console.log('visible panel    :', visiblePanel);
  console.log('login overlay up :', loginOverlayPresent);

  console.log('\n=== /api/* RESPONSES ===');
  for (const r of responses) console.log(`  ${r.status}  ${r.url}`);

  console.log('\n=== CONSOLE (last 40) ===');
  for (const m of consoleMsgs.slice(-40)) console.log(' ', m);

  console.log('\n=== PAGE ERRORS ===');
  if (pageErrors.length === 0) console.log('  (none)');
  for (const e of pageErrors) console.log('  ' + e.split('\n').slice(0, 4).join('\n  '));

  console.log('\n=== REQUEST FAILURES ===');
  if (failedReqs.length === 0) console.log('  (none)');
  for (const r of failedReqs) console.log('  ' + r);

  await browser.close();
  db.close();
}

main().catch(err => {
  console.error('probe crashed:', err);
  process.exit(2);
});
