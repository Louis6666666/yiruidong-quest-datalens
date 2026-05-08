const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');

const {
  hashPassword,
  verifyPassword,
  roleAtLeast,
  AuthError,
} = require('../src/services/authUserService');

test('hashPassword produces a "scrypt:salt:hash" string with non-empty parts', () => {
  const stored = hashPassword('correct-horse-battery-staple');
  const parts = stored.split(':');
  assert.equal(parts.length, 3);
  assert.equal(parts[0], 'scrypt');
  assert.ok(parts[1].length > 0, 'salt hex must be present');
  assert.ok(parts[2].length > 0, 'hash hex must be present');
});

test('hashPassword salts the same password to different hashes', () => {
  const a = hashPassword('correct-horse-battery-staple');
  const b = hashPassword('correct-horse-battery-staple');
  assert.notEqual(a, b, 'fresh salts must produce distinct stored values');
});

test('verifyPassword accepts the original and rejects everything else', () => {
  const stored = hashPassword('correct-horse-battery-staple');
  assert.equal(verifyPassword('correct-horse-battery-staple', stored), true);
  assert.equal(verifyPassword('correct-horse-battery-stapl', stored), false);   // off-by-one
  assert.equal(verifyPassword('CORRECT-horse-battery-staple', stored), false);  // case-sensitive
  assert.equal(verifyPassword('', stored), false);
});

test('verifyPassword rejects malformed stored values without throwing', () => {
  assert.equal(verifyPassword('whatever', ''), false);
  assert.equal(verifyPassword('whatever', 'not-a-scrypt-string'), false);
  assert.equal(verifyPassword('whatever', 'scrypt:badhex:badhex'), false);
  assert.equal(verifyPassword('whatever', 'plaintext:salt:hash'), false);
  assert.equal(verifyPassword('whatever', null), false);
});

test('hashPassword throws AuthError for too-short passwords (8-char minimum)', () => {
  assert.throws(() => hashPassword('short'), e => e instanceof AuthError && e.code === 'weak_password');
  assert.throws(() => hashPassword(''), e => e instanceof AuthError && e.code === 'weak_password');
  // Boundary: 8 chars exactly is allowed.
  assert.doesNotThrow(() => hashPassword('12345678'));
});

test('roleAtLeast respects viewer < operator < admin ordering', () => {
  // admin can do anything operator/viewer can
  assert.equal(roleAtLeast('admin', 'viewer'), true);
  assert.equal(roleAtLeast('admin', 'operator'), true);
  assert.equal(roleAtLeast('admin', 'admin'), true);
  // operator can do viewer + operator but NOT admin
  assert.equal(roleAtLeast('operator', 'viewer'), true);
  assert.equal(roleAtLeast('operator', 'operator'), true);
  assert.equal(roleAtLeast('operator', 'admin'), false);
  // viewer can ONLY do viewer
  assert.equal(roleAtLeast('viewer', 'viewer'), true);
  assert.equal(roleAtLeast('viewer', 'operator'), false);
  assert.equal(roleAtLeast('viewer', 'admin'), false);
});

test('roleAtLeast returns false for missing / unknown roles (defensive)', () => {
  assert.equal(roleAtLeast(undefined, 'viewer'), false);
  assert.equal(roleAtLeast(null, 'viewer'), false);
  assert.equal(roleAtLeast('not-a-role', 'viewer'), false);
});
