import { getDb } from '@config/database';

export interface AuthSession {
  id: number;
  cookies?: string;
  user_agent?: string;
  logged_in: number;
  last_check?: string;
  expires_at?: string;
  created_at: string;
  updated_at: string;
}

export const AuthSessionModel = {
  getLatest(): AuthSession | undefined {
    ensureAuthSessionColumns();
    return getDb().prepare(
      'SELECT * FROM auth_sessions ORDER BY id DESC LIMIT 1'
    ).get() as AuthSession | undefined;
  },

  upsert(data: { cookies: string; user_agent?: string; logged_in: boolean; expires_at?: string }): void {
    ensureAuthSessionColumns();
    const db = getDb();
    const existing = AuthSessionModel.getLatest();
    const params = {
      cookies: data.cookies,
      user_agent: data.user_agent ?? null,
      logged_in: data.logged_in ? 1 : 0,
      expires_at: data.expires_at ?? null,
    };

    if (existing) {
      db.prepare(`
        UPDATE auth_sessions
        SET cookies=@cookies, user_agent=@user_agent, logged_in=@logged_in,
            expires_at=@expires_at, last_check=datetime('now'), updated_at=datetime('now')
        WHERE id=@id
      `).run({ ...params, id: existing.id });
    } else {
      db.prepare(`
        INSERT INTO auth_sessions (cookies, user_agent, logged_in, expires_at, last_check)
        VALUES (@cookies, @user_agent, @logged_in, @expires_at, datetime('now'))
      `).run(params);
    }
  },

  markChecked(id: number, logged_in: boolean): void {
    ensureAuthSessionColumns();
    getDb().prepare(`
      UPDATE auth_sessions SET logged_in=?, last_check=datetime('now'), updated_at=datetime('now') WHERE id=?
    `).run(logged_in ? 1 : 0, id);
  },
};

function ensureAuthSessionColumns(): void {
  const db = getDb();
  const columns = db.prepare('PRAGMA table_info(auth_sessions)').all() as Array<{ name: string }>;
  const names = new Set(columns.map(column => column.name));

  if (!names.has('user_agent')) {
    db.prepare('ALTER TABLE auth_sessions ADD COLUMN user_agent TEXT').run();
  }

  if (!names.has('last_check')) {
    db.prepare('ALTER TABLE auth_sessions ADD COLUMN last_check TEXT').run();
  }
}
