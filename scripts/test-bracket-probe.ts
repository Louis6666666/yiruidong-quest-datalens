/**
 * Bracket-then-Probe small-sample tests.
 *
 * Tests the new pre-sweep + escalate-suppress logic against known-shape data:
 *   T1  HNF overview gap (2025-07 ~ 2026-05) — should detect 2026-04-27 island
 *   T2  HN paid engagement regression (2025-01 ~ 2026-05) — should keep escalate
 *
 * Run via:
 *   npx ts-node -r tsconfig-paths/register scripts/test-bracket-probe.ts <test>
 *   where <test> ∈ {hnf-overview, hnp-engagement}
 */
import Database from 'better-sqlite3';
import path from 'path';

const DB = path.resolve(__dirname, '../data/datalens.sqlite');
const BASE_URL = 'http://localhost:4001';

function getAdminToken(): string {
  const db = new Database(DB, { readonly: true });
  const row = db.prepare(
    `SELECT token FROM user_sessions WHERE user_id=1 AND expires_at > datetime('now') ORDER BY created_at DESC LIMIT 1`,
  ).get() as { token: string } | undefined;
  db.close();
  if (!row) throw new Error('No valid admin session');
  return row.token;
}

/** Build Mon–Sun weekly ranges between startMon and endSun inclusive. */
function weeklyRanges(startMon: string, endSun: string): Array<{ startDate: string; endDate: string }> {
  const out: Array<{ startDate: string; endDate: string }> = [];
  const cur = new Date(`${startMon}T00:00:00`);
  const end = new Date(`${endSun}T00:00:00`);
  while (cur <= end) {
    const sun = new Date(cur);
    sun.setDate(sun.getDate() + 6);
    if (sun > end) break;
    const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    out.push({ startDate: fmt(cur), endDate: fmt(sun) });
    cur.setDate(cur.getDate() + 7);
  }
  return out;
}

interface TestSpec {
  name: string;
  productId: string;
  panels: string[];
  startMon: string;
  endSun: string;
  forceRecollect: boolean;
  expect: string;
}

const TESTS: Record<string, TestSpec> = {
  'hnf-overview': {
    name: 'HNF overview gap (live island target)',
    productId: '6904307006303740',
    panels: ['overview'],
    startMon: '2025-07-14',
    endSun: '2026-05-10',
    forceRecollect: false,
    expect: 'Pre-sweep probes 2026-05-04..05-10 (cache hit) → liveAtNewest=true; main sweep dead 2025-07~2026-04 with SUPPRESS log; 2026-04-27..05-03 should succeed',
  },
  'hnp-engagement': {
    name: 'HN paid engagement regression (escalate should still fire)',
    productId: '8921525787889402',
    panels: ['engagement'],
    startMon: '2025-01-06',
    endSun: '2026-05-10',
    forceRecollect: false,
    expect: 'Pre-sweep probes 2026-05-04..05-10 → expect dead (no engagement) → liveAtNewest=false; main sweep should escalate after 3 consec fails like before (no SUPPRESS log)',
  },
  'hnp-funnel': {
    name: 'HN paid funnel gap (SUPPRESS path target)',
    productId: '8921525787889402',
    panels: ['funnel'],
    startMon: '2026-02-02',
    endSun: '2026-05-10',
    forceRecollect: false,
    expect: 'Pre-sweep probes 2026-05-04..05-10 for event-surface + last-touch. If newest alive: main sweep should SUPPRESS escalate when hitting any dead cluster in middle. If newest dead: normal escalate. Either way: zero false-Escalation in the 14-week window, and we discover the real boundary at 2026-03-22.',
  },
};

async function main() {
  const which = process.argv[2];
  if (!which || !TESTS[which]) {
    console.error('Usage: ts-node scripts/test-bracket-probe.ts <hnf-overview|hnp-engagement>');
    process.exit(1);
  }
  const t = TESTS[which];
  const ranges = weeklyRanges(t.startMon, t.endSun);
  console.log(`[test:${which}] ${t.name}`);
  console.log(`[test:${which}] product=${t.productId} panels=${t.panels.join(',')} ranges=${ranges.length} (${t.startMon}..${t.endSun})`);
  console.log(`[test:${which}] forceRecollect=${t.forceRecollect}`);
  console.log(`[test:${which}] expect: ${t.expect}`);
  console.log();

  const token = getAdminToken();
  const body = {
    productIds: [t.productId],
    panels: t.panels,
    productDateRanges: [{ productId: t.productId, dateRanges: ranges }],
    forceRecollect: t.forceRecollect,
  };

  console.log(`[test:${which}] POSTing to /api/scrape/run...`);
  const startTs = Date.now();
  const res = await fetch(`${BASE_URL}/api/scrape/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: `qd_session=${token}` },
    body: JSON.stringify(body),
  });
  const data = await res.json() as { ok: boolean; data?: any; error?: string };
  const elapsed = Math.round((Date.now() - startTs) / 1000);
  console.log(`[test:${which}] response in ${elapsed}s, status=${res.status}`);
  console.log(JSON.stringify(data, null, 2));
}

main().catch(err => {
  console.error('[test] crashed:', err);
  process.exit(2);
});
