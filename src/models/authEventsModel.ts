/**
 * authEventsModel — append-only audit log for security-relevant events.
 *
 * Events are recorded by authUserService (login success/fail) and the
 * /api/users/* admin routes (password change, role change, deactivate, etc).
 * Read access is admin-only via GET /api/users/events.
 *
 * Design intent: gives the operator a queryable answer to questions like
 * "when did anyone fail to log in last week?" without grep'ing winston log
 * files. Internal-LAN deployment doesn't need full SIEM rigor.
 */

import { getDb } from '@config/database';

export type AuthEventType =
  | 'login_success'
  | 'login_fail'
  | 'logout'
  | 'password_change'
  | 'role_change'
  | 'deactivate'
  | 'activate'
  | 'user_created'
  | 'sessions_revoked';

export interface AuthEvent {
  id: number;
  event_type: AuthEventType;
  actor_id: number | null;
  target_user_id: number | null;
  ip: string | null;
  user_agent: string | null;
  detail: string | null;
  created_at: string;
}

export interface AuthEventInput {
  event_type: AuthEventType;
  actor_id?: number | null;
  target_user_id?: number | null;
  ip?: string | null;
  user_agent?: string | null;
  detail?: string | null;
}

export const AuthEventsModel = {
  insert(event: AuthEventInput): void {
    getDb().prepare(
      `INSERT INTO auth_events (event_type, actor_id, target_user_id, ip, user_agent, detail)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      event.event_type,
      event.actor_id ?? null,
      event.target_user_id ?? null,
      event.ip ?? null,
      event.user_agent ?? null,
      event.detail ?? null,
    );
  },

  /** List recent events, newest first. Admin-only via the route guard. */
  recent(limit = 100): AuthEvent[] {
    const capped = Math.min(Math.max(limit | 0, 1), 1000);
    return getDb().prepare(
      `SELECT * FROM auth_events ORDER BY created_at DESC, id DESC LIMIT ?`
    ).all(capped) as AuthEvent[];
  },

  /** Filter by target user (admin's user-detail page). */
  forTargetUser(userId: number, limit = 100): AuthEvent[] {
    const capped = Math.min(Math.max(limit | 0, 1), 1000);
    return getDb().prepare(
      `SELECT * FROM auth_events WHERE target_user_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ?`
    ).all(userId, capped) as AuthEvent[];
  },
};
