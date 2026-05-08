/**
 * User model — accounts that log into the dashboard.
 *
 * NOT to be confused with auth_sessions / authService, which manage the Meta
 * dashboard cookies the scraper uses. This is dashboard-side user auth.
 */

import { getDb } from '@config/database';

export type UserRole = 'viewer' | 'operator' | 'admin';

export interface User {
  id: number;
  email: string;
  password_hash: string;
  role: UserRole;
  display_name: string | null;
  is_active: number;       // SQLite stores boolean as 0/1
  created_at: string;
  last_login_at: string | null;
}

/** Public projection — never expose the password_hash to API responses. */
export type SafeUser = Omit<User, 'password_hash'>;

function toSafe(user: User): SafeUser {
  const { password_hash: _hash, ...rest } = user;
  return rest;
}

export const UserModel = {
  findById(id: number): User | null {
    return getDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as User | undefined ?? null;
  },

  findByEmail(email: string): User | null {
    // Case-insensitive lookup so "Foo@bar.com" and "foo@bar.com" hit the same row.
    return getDb()
      .prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)')
      .get(email) as User | undefined ?? null;
  },

  list(): SafeUser[] {
    const rows = getDb().prepare(
      'SELECT * FROM users ORDER BY id ASC'
    ).all() as User[];
    return rows.map(toSafe);
  },

  create(input: { email: string; password_hash: string; role: UserRole; display_name?: string | null }): SafeUser {
    const stmt = getDb().prepare(
      `INSERT INTO users (email, password_hash, role, display_name)
       VALUES (?, ?, ?, ?)`
    );
    const info = stmt.run(input.email, input.password_hash, input.role, input.display_name ?? null);
    const created = this.findById(info.lastInsertRowid as number);
    if (!created) throw new Error('user create returned no row');
    return toSafe(created);
  },

  updateRole(id: number, role: UserRole): void {
    getDb().prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  },

  updatePasswordHash(id: number, password_hash: string): void {
    getDb().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(password_hash, id);
  },

  setActive(id: number, active: boolean): void {
    getDb().prepare('UPDATE users SET is_active = ? WHERE id = ?').run(active ? 1 : 0, id);
  },

  /** Update last_login_at to now. Called from authUserService on successful login. */
  touchLastLogin(id: number): void {
    getDb().prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(id);
  },

  /** Public projection helper — exported so route handlers don't accidentally serialize the hash. */
  toSafe,
};
