/**
 * Authentication + role-authorization middleware.
 *
 * requireAuth   — parses the qd_session cookie, validates the session row,
 *                 attaches req.user / req.sessionToken, slides session expiry,
 *                 401s on miss or expired token.
 * requireRole   — parameterized middleware that 403s callers below the given
 *                 minimum role tier (viewer < operator < admin).
 *
 * Both should run AFTER express.json() and ahead of any route that needs
 * auth. They never run for /health or /api/users/login (intentionally
 * unprotected so a logged-out client can sign in).
 */

import type { Request, Response, NextFunction } from 'express';
import { logger } from '@config/logger';
import { UserModel, type UserRole } from '@models/userModel';
import { UserSessionModel } from '@models/userSessionModel';
import { roleAtLeast, refreshSessionExpiry, SESSION_LIFETIME } from '@services/authUserService';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: { id: number; email: string; role: UserRole; display_name: string | null };
      sessionToken?: string;
    }
  }
}

/** Pull the session token out of the Cookie header. Tiny parser, no `cookie` dep. */
function readSessionCookie(req: Request): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  const target = `${SESSION_LIFETIME.COOKIE_NAME}=`;
  for (const raw of header.split(';')) {
    const trimmed = raw.trim();
    if (trimmed.startsWith(target)) {
      const value = trimmed.slice(target.length);
      return value || null;
    }
  }
  return null;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = readSessionCookie(req);
  if (!token) {
    res.status(401).json({ ok: false, error: 'authentication required' });
    return;
  }
  const session = UserSessionModel.findValidByToken(token);
  if (!session) {
    res.status(401).json({ ok: false, error: 'session expired or invalid' });
    return;
  }
  const user = UserModel.findById(session.user_id);
  if (!user || !user.is_active) {
    UserSessionModel.delete(token);
    res.status(401).json({ ok: false, error: 'account deactivated' });
    return;
  }

  // Attach context for downstream handlers.
  req.user = { id: user.id, email: user.email, role: user.role, display_name: user.display_name };
  req.sessionToken = token;

  // Sliding expiry: every authed request pushes the deadline forward by the
  // full lifetime so an active operator never gets kicked. Idle sessions
  // still expire on the original schedule.
  refreshSessionExpiry(token);

  next();
}

export function requireRole(min: UserRole) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      // Defensive: this middleware must come AFTER requireAuth. If it didn't,
      // tell the operator clearly rather than letting the request through.
      res.status(401).json({ ok: false, error: 'authentication required' });
      return;
    }
    if (!roleAtLeast(req.user.role, min)) {
      logger.warn('forbidden — insufficient role', {
        userId: req.user.id, email: req.user.email, actual: req.user.role, required: min,
        path: req.path,
      });
      res.status(403).json({ ok: false, error: `requires ${min} role` });
      return;
    }
    next();
  };
}
