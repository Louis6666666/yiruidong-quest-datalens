/**
 * /api/users/* — dashboard user authentication + admin user management.
 *
 *   POST   /api/users/login      public; verify credentials, set qd_session cookie
 *   POST   /api/users/logout     authed; delete session, clear cookie
 *   GET    /api/users/me         authed; return {email, role, display_name}
 *   GET    /api/users            admin; list all users
 *   POST   /api/users            admin; create a new user (any role)
 *   PATCH  /api/users/:id        admin; update role / display / active / password
 *   DELETE /api/users/:id        admin; deactivate (we do NOT hard-delete so
 *                                user_sessions FK and audit history stay intact)
 *
 * The Cookie is `qd_session=<token>; HttpOnly; SameSite=Strict; Path=/;
 * Max-Age=<7d in seconds>`. We set Secure only when the request was made
 * over HTTPS so dev (http://localhost:4001) still works.
 */

import { Router, type Request, type Response } from 'express';
import { logger } from '@config/logger';
import { UserModel, type UserRole } from '@models/userModel';
import { UserSessionModel } from '@models/userSessionModel';
import { AuthEventsModel } from '@models/authEventsModel';
import {
  login as svcLogin,
  logout as svcLogout,
  createUser as svcCreateUser,
  changePassword as svcChangePassword,
  changeOwnPassword as svcChangeOwnPassword,
  AuthError,
  SESSION_LIFETIME,
} from '@services/authUserService';
import { requireAuth, requireRole } from '../middleware/auth';

const router = Router();
const USER_MANAGEMENT_OWNER_EMAIL = 'louisdong1231@gmail.com';

function canManageUsers(req: Request): boolean {
  return (req.user?.email ?? '').toLowerCase() === USER_MANAGEMENT_OWNER_EMAIL;
}

function requireUserManagementOwner(req: Request, res: Response, next: () => void): void {
  if (!canManageUsers(req)) {
    res.status(403).json({ ok: false, error: 'user management is restricted' });
    return;
  }
  next();
}

function setSessionCookie(req: Request, res: Response, token: string, expiresAt: string): void {
  const maxAgeSeconds = Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000);
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `${SESSION_LIFETIME.COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${Math.max(0, maxAgeSeconds)}`,
  ];
  if (isHttps) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', `${SESSION_LIFETIME.COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

// ── In-memory rate limiter for /login (per IP, sliding 60s window) ──
// Tiny defense against credential-stuffing on a long-running personal box.
// 5 attempts / minute / IP. Authentic logins are rare so this never gets in
// the way; brute-force gets a 429 fast.
const loginAttempts = new Map<string, number[]>();
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 60_000;

function recordLoginAttempt(ip: string): boolean {
  const now = Date.now();
  const list = (loginAttempts.get(ip) ?? []).filter(t => now - t < LOGIN_WINDOW_MS);
  list.push(now);
  loginAttempts.set(ip, list);
  return list.length <= LOGIN_LIMIT;
}

// ── Routes ────────────────────────────────────────────────────────────────

router.post('/login', (req, res) => {
  const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
  if (!recordLoginAttempt(ip)) {
    res.status(429).json({ ok: false, error: 'too many login attempts; try again in a minute' });
    return;
  }
  const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
  if (!email || !password) {
    res.status(400).json({ ok: false, error: 'email and password required' });
    return;
  }
  try {
    const result = svcLogin(email, password, {
      ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
    setSessionCookie(req, res, result.token, result.expiresAt);
    res.json({ ok: true, data: { user: result.user, expiresAt: result.expiresAt } });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(401).json({ ok: false, error: err.message });
    } else {
      logger.error('login error', { err: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ ok: false, error: 'internal error' });
    }
  }
});

router.post('/logout', requireAuth, (req, res) => {
  if (req.sessionToken) svcLogout(req.sessionToken);
  AuthEventsModel.insert({
    event_type: 'logout', actor_id: req.user!.id, target_user_id: req.user!.id,
  });
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req, res) => {
  // Surface "your previous login at X from Y" so the operator can spot a
  // session they don't recognize. Pulled from user_sessions, excluding the
  // current cookie's session.
  let previousLogin: { at: string; ip: string | null } | null = null;
  if (req.sessionToken) {
    const prev = UserSessionModel.findPreviousForUser(req.user!.id, req.sessionToken);
    if (prev) previousLogin = { at: prev.created_at, ip: prev.ip };
  }
  res.json({ ok: true, data: { ...req.user, previousLogin, canManageUsers: canManageUsers(req) } });
});

/** Self password change. Verifies current password, swaps hash, revokes
 *  every OTHER session (caller's stays alive). */
router.post('/me/password', requireAuth, (req, res) => {
  const { current, next } = (req.body ?? {}) as { current?: string; next?: string };
  if (!current || !next) {
    res.status(400).json({ ok: false, error: 'current and next required' });
    return;
  }
  try {
    svcChangeOwnPassword(req.user!.id, current, next, req.sessionToken!);
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(err.code === 'invalid_credentials' ? 401 : 400)
        .json({ ok: false, error: err.message });
    } else {
      logger.error('self password change error', { err: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ ok: false, error: 'internal error' });
    }
  }
});

/** Self "logout other devices". Returns the number of revoked sessions. */
router.post('/me/sessions/revoke-others', requireAuth, (req, res) => {
  const removed = UserSessionModel.deleteAllForUserExcept(req.user!.id, req.sessionToken!);
  AuthEventsModel.insert({
    event_type: 'sessions_revoked', actor_id: req.user!.id, target_user_id: req.user!.id,
    detail: `${removed} session(s)`,
  });
  res.json({ ok: true, data: { revoked: removed } });
});

router.get('/', requireAuth, requireRole('admin'), requireUserManagementOwner, (_req, res) => {
  res.json({ ok: true, data: UserModel.list() });
});

router.post('/', requireAuth, requireRole('admin'), requireUserManagementOwner, (req, res) => {
  const { email, password, role, display_name } = (req.body ?? {}) as {
    email?: string;
    password?: string;
    role?: UserRole;
    display_name?: string | null;
  };
  if (!email || !password || !role) {
    res.status(400).json({ ok: false, error: 'email, password, role required' });
    return;
  }
  try {
    const user = svcCreateUser({ email, password, role, display_name: display_name ?? null });
    AuthEventsModel.insert({
      event_type: 'user_created', actor_id: req.user!.id, target_user_id: user.id,
      detail: `email=${user.email}, role=${user.role}`,
    });
    logger.info('admin created user', { actor: req.user!.id, target: user.id, role: user.role });
    res.status(201).json({ ok: true, data: user });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(400).json({ ok: false, error: err.message });
    } else {
      logger.error('user create error', { err: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ ok: false, error: 'internal error' });
    }
  }
});

/** GET /api/users/events — recent auth audit log (admin-only). Optional
 *  ?target=<userId> filters to one user. */
router.get('/events', requireAuth, requireRole('admin'), requireUserManagementOwner, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);
  const target = req.query.target ? Number(req.query.target) : null;
  const data = target && Number.isFinite(target)
    ? AuthEventsModel.forTargetUser(target, limit)
    : AuthEventsModel.recent(limit);
  res.json({ ok: true, data, total: data.length });
});

router.patch('/:id', requireAuth, requireRole('admin'), requireUserManagementOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ ok: false, error: 'invalid id' });
    return;
  }
  const target = UserModel.findById(id);
  if (!target) {
    res.status(404).json({ ok: false, error: 'not found' });
    return;
  }
  const body = (req.body ?? {}) as {
    role?: UserRole;
    is_active?: boolean;
    password?: string;
    display_name?: string | null;
  };
  // Defensive: refuse to demote / deactivate the only remaining active admin
  // (otherwise an admin can lock everyone out by accident).
  if (body.role && body.role !== 'admin' || body.is_active === false) {
    if (target.role === 'admin' && target.is_active) {
      const otherAdmins = UserModel.list().filter(u => u.role === 'admin' && u.is_active && u.id !== id);
      if (otherAdmins.length === 0) {
        res.status(409).json({ ok: false, error: 'cannot demote / deactivate the only active admin' });
        return;
      }
    }
  }
  try {
    const before = target;
    if (body.role && body.role !== before.role) {
      UserModel.updateRole(id, body.role);
      AuthEventsModel.insert({
        event_type: 'role_change', actor_id: req.user!.id, target_user_id: id,
        detail: `${before.role} → ${body.role}`,
      });
    }
    if (typeof body.is_active === 'boolean' && Boolean(body.is_active) !== Boolean(before.is_active)) {
      UserModel.setActive(id, body.is_active);
      AuthEventsModel.insert({
        event_type: body.is_active ? 'activate' : 'deactivate',
        actor_id: req.user!.id, target_user_id: id,
      });
    }
    if (body.display_name !== undefined) {
      // No dedicated setter — reuse direct stmt path. Keep null/empty as null.
      const value = body.display_name && body.display_name.trim() ? body.display_name.trim() : null;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { getDb } = require('@config/database');
      getDb().prepare('UPDATE users SET display_name = ? WHERE id = ?').run(value, id);
    }
    if (body.password) {
      svcChangePassword(id, body.password);
      AuthEventsModel.insert({
        event_type: 'password_change', actor_id: req.user!.id, target_user_id: id,
        detail: 'admin reset',
      });
    }
    if (body.is_active === false) {
      // Sign the target out everywhere when deactivated.
      UserSessionModel.deleteAllForUser(id);
    }
    const refreshed = UserModel.findById(id);
    if (!refreshed) throw new Error('user disappeared mid-update');
    logger.info('admin updated user', { actor: req.user!.id, target: id, changes: Object.keys(body) });
    res.json({ ok: true, data: UserModel.toSafe(refreshed) });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(400).json({ ok: false, error: err.message });
    } else {
      logger.error('user update error', { err: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ ok: false, error: 'internal error' });
    }
  }
});

router.delete('/:id', requireAuth, requireRole('admin'), requireUserManagementOwner, (req, res) => {
  // Soft-delete via deactivate. Hard-delete would orphan FKs and lose audit
  // trail (who created which scrape run, etc).
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ ok: false, error: 'invalid id' });
    return;
  }
  const target = UserModel.findById(id);
  if (!target) {
    res.status(404).json({ ok: false, error: 'not found' });
    return;
  }
  if (target.role === 'admin' && target.is_active) {
    const otherAdmins = UserModel.list().filter(u => u.role === 'admin' && u.is_active && u.id !== id);
    if (otherAdmins.length === 0) {
      res.status(409).json({ ok: false, error: 'cannot deactivate the only active admin' });
      return;
    }
  }
  if (req.user!.id === id) {
    res.status(409).json({ ok: false, error: 'cannot deactivate yourself' });
    return;
  }
  UserModel.setActive(id, false);
  UserSessionModel.deleteAllForUser(id);
  AuthEventsModel.insert({
    event_type: 'deactivate', actor_id: req.user!.id, target_user_id: id,
    detail: 'via DELETE /api/users/:id',
  });
  logger.info('admin deactivated user', { actor: req.user!.id, target: id });
  res.json({ ok: true });
});

export default router;
