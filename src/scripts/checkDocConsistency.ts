/**
 * checkDocConsistency — flag drift between CLAUDE.md and the actual code/DB.
 *
 * The project doc is hand-maintained and easy to forget when something
 * structural changes. This script catches the categories that have actually
 * burned us:
 *
 *   1. Product list (id + product_type) — CLAUDE.md vs `products` table
 *   2. Port — CLAUDE.md vs .env
 *   3. Migrations list — CLAUDE.md vs migrations/ directory
 *
 * Exit codes:
 *   0  — no drift detected
 *   1  — at least one inconsistency
 *   2  — usage / I/O error
 */

import * as fs from 'fs';
import * as path from 'path';
import { getDb } from '@config/database';

const ROOT = path.resolve(__dirname, '..', '..');
const CLAUDE_MD = path.join(ROOT, 'CLAUDE.md');
const ENV_FILE = path.join(ROOT, '.env');
const MIGRATIONS_DIR = path.join(ROOT, 'migrations');

interface Drift {
  category: string;
  detail: string;
}

function readClaudeMd(): string {
  if (!fs.existsSync(CLAUDE_MD)) {
    process.stderr.write(`CLAUDE.md not found at ${CLAUDE_MD}\n`);
    process.exit(2);
  }
  return fs.readFileSync(CLAUDE_MD, 'utf8');
}

function checkProducts(doc: string): Drift[] {
  const drifts: Drift[] = [];
  const db = getDb();
  const products = db
    .prepare('SELECT id, name, product_type FROM products ORDER BY id')
    .all() as Array<{ id: string; name: string; product_type: string }>;

  for (const p of products) {
    // Look for the product id in the doc, paired with the right product_type
    if (!doc.includes(p.id)) {
      drifts.push({ category: 'products', detail: `DB product ${p.name} (${p.id}) not mentioned in CLAUDE.md` });
      continue;
    }
    // Cheap check: name + id + product_type should appear within ~120 chars of each other
    const idIdx = doc.indexOf(p.id);
    const window = doc.slice(Math.max(0, idIdx - 200), idIdx + 200);
    if (!window.includes(p.product_type)) {
      drifts.push({
        category: 'products',
        detail: `${p.name} (${p.id}) listed in CLAUDE.md but product_type=${p.product_type} not in surrounding text`,
      });
    }
    if (!window.includes(p.name)) {
      drifts.push({
        category: 'products',
        detail: `${p.id} listed in CLAUDE.md but name="${p.name}" not in surrounding text`,
      });
    }
  }
  return drifts;
}

function readEnvPort(): string | null {
  if (!fs.existsSync(ENV_FILE)) return null;
  const text = fs.readFileSync(ENV_FILE, 'utf8');
  const match = text.match(/^\s*PORT\s*=\s*(\d+)/m);
  return match ? match[1] : null;
}

function checkPort(doc: string): Drift[] {
  const envPort = readEnvPort();
  if (!envPort) return [];
  // CLAUDE.md says "Port is 4001" — pull the documented port and compare
  const docMatch = doc.match(/Port is (\d+)/);
  if (!docMatch) {
    return [{ category: 'port', detail: `.env PORT=${envPort} but CLAUDE.md has no "Port is N" statement` }];
  }
  if (docMatch[1] !== envPort) {
    return [{ category: 'port', detail: `.env PORT=${envPort} but CLAUDE.md says Port is ${docMatch[1]}` }];
  }
  return [];
}

function checkMigrations(doc: string): Drift[] {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql'))
    .sort();

  // CLAUDE.md is allowed to abbreviate consecutive migrations as a range like
  // "003–005_*.sql" or "003-005_*.sql". Expand any such ranges into the set
  // of numbers they cover before checking individual files.
  const docNumbers = new Set<string>();
  // Match exactly 3 digits not adjacent to other digits. Word boundaries
  // don't work here because migration names like "001_initial" make "001"
  // sit between start-of-string and "_", both of which are \w.
  const numRe = /(?:^|[^\d])(\d{3})(?!\d)/g;
  let match: RegExpExecArray | null;
  while ((match = numRe.exec(doc)) !== null) {
    docNumbers.add(match[1]);
  }
  const rangeRe = /(?:^|[^\d])(\d{3})\s*[–-]\s*(\d{3})(?!\d)/g;
  let rangeMatch: RegExpExecArray | null;
  while ((rangeMatch = rangeRe.exec(doc)) !== null) {
    const lo = parseInt(rangeMatch[1], 10);
    const hi = parseInt(rangeMatch[2], 10);
    if (Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi && hi - lo <= 50) {
      for (let n = lo; n <= hi; n += 1) {
        docNumbers.add(String(n).padStart(3, '0'));
      }
    }
  }

  const drifts: Drift[] = [];
  for (const f of files) {
    const num = f.match(/^(\d+)/)?.[1];
    if (!num) continue;
    if (!docNumbers.has(num)) {
      drifts.push({ category: 'migrations', detail: `Migration ${f} exists on disk but its number is not mentioned in CLAUDE.md` });
    }
  }
  return drifts;
}

function main(): number {
  const doc = readClaudeMd();
  const drifts: Drift[] = [
    ...checkProducts(doc),
    ...checkPort(doc),
    ...checkMigrations(doc),
  ];

  if (drifts.length === 0) {
    process.stdout.write('CLAUDE.md is consistent with code/DB.\n');
    return 0;
  }

  process.stdout.write(`Found ${drifts.length} drift(s):\n`);
  for (const d of drifts) {
    process.stdout.write(`  [${d.category}] ${d.detail}\n`);
  }
  return 1;
}

process.exit(main());
