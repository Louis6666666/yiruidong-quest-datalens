/**
 * User session storage — server-side session table looked up on every authed
 * request via the qd_session HttpOnly cookie. We chose server-side sessions
 * over JWT because: (a) revocation is easy (delete the row); (b) we don't
 * need cross-service stateless verification; (c) sqlite is already on disk.
 *
 * Token format: 32 bytes random hex (64 chars). Generated in authUserService.
 *
 * Expiration: 7 days rolling. Each request that successfully attaches req.user
 * extends the session via extendExpiry so an active operator never gets
 * kicked out mid-session, but an idle one rolls off after 7 quiet days.
 */

import { getDb } from '@config/database';

export interface UserSession {
  token: string;
  user_id: number;
  expires_at: string;
  created_at: string;
  ip: string | null;
  user_agent: string | null;
}

export const UserSessionModel = {
  create(input: {
    token: string;
    user_id: number;
    expires_at: string;
    ip?: string | null;
    user_agent?: string | null;
  }): UserSession {
    getDb().prepare(
      `INSERT INTO user_sessions (token, user_id, expires_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?)`
    ).run(input.token, input.user_id, input.expires_at, input.ip ?? null, input.user_agent ?? null);
    const created = this.findByToken(input.token);
    if (!created) throw new Error('session create returned no row');
    return created;
  },

  findByToken(token: string): UserSession | null {
    return getDb()
      .prepare('SELECT * FROM user_sessions WHERE token = ?')
      .get(token) as UserSession | undefined ?? null;
  },

  /**
   * Returns the session only if it exists AND has not yet expired. Callers
   * should treat a null return identically to "no cookie" — there's no
   * meaningful distinction once the token is unusable.
   */
  findValidByToken(token: string): UserSession | null {
    const session = this.findByToken(token);
    if (!session) return null;
    if (new Date(session.expires_at).getTime() <= Date.now()) return null;
    return session;
  },

  delete(token: string): void {
    getDb().prepare('DELETE FROM user_sessions WHERE token = ?').run(token);
  },

  /** Logout-all-devices: nuke every session for a user. */
  deleteAllForUser(user_id: number): void {
    getDb().prepare('DELETE FROM user_sessions WHERE user_id = ?').run(user_id);
  },

  /** Self "logout other devices": revoke every session except the caller's. */
  deleteAllForUserExcept(user_id: number, keep_token: string): number {
    const info = getDb()
      .prepare('DELETE FROM user_sessions WHERE user_id = ? AND token != ?')
      .run(user_id, keep_token);
    return info.changes;
  },

  /** Most recent session predating the given token. Used to surface
   *  "previous login at X from Y" on the dashboard. */
  findPreviousForUser(user_id: number, exclude_token: string): UserSession | null {
    return getDb().prepare(
      `SELECT * FROM user_sessions
       WHERE user_id = ? AND token != ?
       ORDER BY created_at DESC LIMIT 1`
    ).get(user_id, exclude_token) as UserSession | undefined ?? null;
  },

  /** Slide the expiry forward (e.g. on every authed request). */
  extendExpiry(token: string, new_expires_at: string): void {
    getDb().prepare('UPDATE user_sessions SET expires_at = ? WHERE token = ?')
      .run(new_expires_at, token);
  },

  /** Periodic housekeeping — called by a future cron, not yet wired. */
  cleanupExpired(): number {
    const info = getDb()
      .prepare("DELETE FROM user_sessions WHERE expires_at <= datetime('now')")
      .run();
    return info.changes;
  },
};
