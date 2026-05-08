/**
 * Dashboard user authentication service. Distinct from src/services/authService.ts
 * (which manages Meta cookie auth for the scraper).
 *
 * Password storage: scrypt (Node built-in, NIST-preferred over bcrypt for
 * password hashing, no native build dep). Format `scrypt:<salt-hex>:<hash-hex>`.
 * Salt is 16 bytes; output is 64 bytes. Verification uses timingSafeEqual.
 *
 * Sessions: 32-byte hex token, rolling 7-day expiry. The cookie is set by
 * the route handler (this service just returns the token); the auth
 * middleware extends the expiry on every authed request.
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { logger } from '@config/logger';
import { UserModel, type User, type UserRole, type SafeUser } from '@models/userModel';
import { UserSessionModel } from '@models/userSessionModel';
import { AuthEventsModel } from '@models/authEventsModel';

const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_PREFIX = 'scrypt';

const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const SESSION_TOKEN_BYTES = 32;
const PASSWORD_MIN_LENGTH = 8;

export class AuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function hashPassword(password: string): string {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    throw new AuthError('weak_password', `password must be at least ${PASSWORD_MIN_LENGTH} characters`);
  }
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `${SCRYPT_PREFIX}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== SCRYPT_PREFIX) return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (!salt.length || !expected.length) return false;
  let actual: Buffer;
  try {
    actual = scryptSync(password, salt, expected.length);
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/**
 * Role rank — operator rank > viewer rank, etc. Used by requireRole middleware
 * to allow a higher-tier user through a lower-tier gate. Exposed here (rather
 * than in middleware/auth.ts) so route handlers can check intra-handler too,
 * e.g. when surfacing role-conditional fields in a response body.
 */
const ROLE_RANK: Record<UserRole, number> = { viewer: 1, operator: 2, admin: 3 };

export function roleAtLeast(actual: UserRole | undefined, min: UserRole): boolean {
  if (!actual) return false;
  return (ROLE_RANK[actual] ?? 0) >= (ROLE_RANK[min] ?? 0);
}

export interface LoginResult {
  user: SafeUser;
  token: string;
  expiresAt: string;       // ISO 8601
}

/**
 * Verify credentials and create a server-side session row.
 * Throws AuthError on bad email / wrong password / inactive account so the
 * route can map to a single 401 without leaking which check failed.
 */
export function login(
  email: string,
  password: string,
  meta: { ip?: string | null; userAgent?: string | null } = {},
): LoginResult {
  const user = UserModel.findByEmail(email);
  if (!user) {
    AuthEventsModel.insert({
      event_type: 'login_fail', actor_id: null, target_user_id: null,
      ip: meta.ip ?? null, user_agent: meta.userAgent ?? null,
      detail: `email=${email} (no such user)`,
    });
    throw new AuthError('invalid_credentials', 'invalid email or password');
  }
  if (!user.is_active) {
    AuthEventsModel.insert({
      event_type: 'login_fail', actor_id: null, target_user_id: user.id,
      ip: meta.ip ?? null, user_agent: meta.userAgent ?? null,
      detail: 'account inactive',
    });
    throw new AuthError('inactive', 'account is deactivated');
  }
  if (!verifyPassword(password, user.password_hash)) {
    AuthEventsModel.insert({
      event_type: 'login_fail', actor_id: null, target_user_id: user.id,
      ip: meta.ip ?? null, user_agent: meta.userAgent ?? null,
      detail: 'wrong password',
    });
    throw new AuthError('invalid_credentials', 'invalid email or password');
  }
  const token = randomBytes(SESSION_TOKEN_BYTES).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS).toISOString();
  UserSessionModel.create({
    token, user_id: user.id, expires_at: expiresAt,
    ip: meta.ip ?? null, user_agent: meta.userAgent ?? null,
  });
  UserModel.touchLastLogin(user.id);
  AuthEventsModel.insert({
    event_type: 'login_success', actor_id: user.id, target_user_id: user.id,
    ip: meta.ip ?? null, user_agent: meta.userAgent ?? null,
    detail: null,
  });
  logger.info('user login', { userId: user.id, email: user.email, ip: meta.ip });
  return { user: UserModel.toSafe(user), token, expiresAt };
}

export function logout(token: string): void {
  UserSessionModel.delete(token);
}

/**
 * Admin-side "create user" — validates inputs and returns the SafeUser.
 * Routes call this from inside a requireRole('admin') guard.
 */
export function createUser(input: {
  email: string;
  password: string;
  role: UserRole;
  display_name?: string | null;
}): SafeUser {
  const email = (input.email ?? '').trim().toLowerCase();
  if (!email || !email.includes('@')) throw new AuthError('invalid_email', 'invalid email');
  if (UserModel.findByEmail(email)) throw new AuthError('email_taken', 'email already in use');
  const validRoles: UserRole[] = ['viewer', 'operator', 'admin'];
  if (!validRoles.includes(input.role)) throw new AuthError('invalid_role', 'invalid role');
  const password_hash = hashPassword(input.password);  // throws weak_password if too short
  return UserModel.create({
    email,
    password_hash,
    role: input.role,
    display_name: input.display_name ?? null,
  });
}

export function changePassword(userId: number, newPassword: string): void {
  const hash = hashPassword(newPassword);
  UserModel.updatePasswordHash(userId, hash);
  // Invalidate all sessions so the user must re-login with the new password.
  UserSessionModel.deleteAllForUser(userId);
}

/**
 * Self-service password change: verify current password before swapping.
 * Throws on weak new password or wrong current password. Caller is the
 * authed user themselves; we keep their CURRENT session alive (caller's
 * cookie still works) and only revoke other devices.
 */
export function changeOwnPassword(
  userId: number,
  currentPassword: string,
  newPassword: string,
  keepSessionToken: string,
): void {
  const user = UserModel.findById(userId);
  if (!user) throw new AuthError('not_found', 'user not found');
  if (!verifyPassword(currentPassword, user.password_hash)) {
    AuthEventsModel.insert({
      event_type: 'password_change', actor_id: userId, target_user_id: userId,
      detail: 'wrong current password (rejected)',
    });
    throw new AuthError('invalid_credentials', 'current password is wrong');
  }
  const hash = hashPassword(newPassword);
  UserModel.updatePasswordHash(userId, hash);
  // Revoke every session except the one the caller is using right now.
  UserSessionModel.deleteAllForUserExcept(userId, keepSessionToken);
  AuthEventsModel.insert({
    event_type: 'password_change', actor_id: userId, target_user_id: userId,
    detail: 'self-service',
  });
}

/** Slide an authed session's expiry to "now + 7 days". */
export function refreshSessionExpiry(token: string): string {
  const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS).toISOString();
  UserSessionModel.extendExpiry(token, expiresAt);
  return expiresAt;
}

export const SESSION_LIFETIME = {
  MS: SESSION_LIFETIME_MS,
  COOKIE_NAME: 'qd_session',
};
