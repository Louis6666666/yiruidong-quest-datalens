import { getDb } from '@config/database';

export interface TiktokAccount {
  id: number;
  product_id: string | null;
  display_name: string;
  source_url: string;
  handle: string | null;
  open_id: string | null;
  union_id: string | null;
  avatar_url: string | null;
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: string | null;
  refresh_expires_at: string | null;
  scopes: string | null;
  oauth_connected_at: string | null;
  oauth_state: string | null;
  oauth_code_verifier: string | null;
  sync_enabled: number;
  sync_status: string;
  last_video_sync_at: string | null;
  last_error: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  video_count?: number;
  latest_video_at?: string | null;
  total_views?: number | null;
}

export interface TiktokAccountInput {
  product_id?: string | null;
  display_name: string;
  source_url: string;
  handle?: string | null;
  sync_enabled?: boolean;
  created_by?: number | null;
}

export interface TiktokOAuthTokenInput {
  open_id?: string | null;
  union_id?: string | null;
  avatar_url?: string | null;
  display_name?: string | null;
  access_token: string;
  refresh_token?: string | null;
  expires_in?: number | null;
  refresh_expires_in?: number | null;
  scope?: string | null;
}

export interface TiktokOAuthChallengeInput {
  state: string;
  code_verifier: string;
}

function isoFromNow(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(Number(seconds))) return null;
  return new Date(Date.now() + Number(seconds) * 1000).toISOString();
}

export const TiktokAccountModel = {
  list(): TiktokAccount[] {
    return getDb().prepare(`
      SELECT a.*,
             COUNT(v.id) AS video_count,
             MAX(v.published_at) AS latest_video_at,
             SUM(COALESCE(latest.views, 0)) AS total_views
      FROM tiktok_accounts a
      LEFT JOIN tiktok_videos v ON v.tiktok_account_id = a.id
      LEFT JOIN tiktok_video_metrics latest
        ON latest.id = (
          SELECT id FROM tiktok_video_metrics
          WHERE video_id_ref = v.id
          ORDER BY metric_date DESC, updated_at DESC, id DESC
          LIMIT 1
        )
      GROUP BY a.id
      ORDER BY a.created_at ASC, a.id ASC
    `).all() as TiktokAccount[];
  },

  findById(id: number): TiktokAccount | null {
    return getDb().prepare('SELECT * FROM tiktok_accounts WHERE id = ?').get(id) as TiktokAccount | undefined ?? null;
  },

  create(input: TiktokAccountInput): TiktokAccount {
    const info = getDb().prepare(`
      INSERT INTO tiktok_accounts
        (product_id, display_name, source_url, handle, sync_enabled, created_by)
      VALUES
        (@product_id, @display_name, @source_url, @handle, @sync_enabled, @created_by)
      ON CONFLICT(source_url) DO UPDATE SET
        product_id=excluded.product_id,
        display_name=excluded.display_name,
        handle=excluded.handle,
        sync_enabled=excluded.sync_enabled,
        updated_at=datetime('now')
    `).run({
      product_id: input.product_id ?? null,
      display_name: input.display_name,
      source_url: input.source_url,
      handle: input.handle ?? null,
      sync_enabled: input.sync_enabled === false ? 0 : 1,
      created_by: input.created_by ?? null,
    });
    const id = info.lastInsertRowid
      || (getDb().prepare('SELECT id FROM tiktok_accounts WHERE source_url = ?').get(input.source_url) as { id: number }).id;
    const account = this.findById(Number(id));
    if (!account) throw new Error('tiktok account create returned no row');
    return account;
  },

  saveOAuthTokens(id: number, input: TiktokOAuthTokenInput): TiktokAccount {
    getDb().prepare(`
      UPDATE tiktok_accounts
      SET open_id=COALESCE(@open_id, open_id),
          union_id=COALESCE(@union_id, union_id),
          avatar_url=COALESCE(@avatar_url, avatar_url),
          display_name=COALESCE(@display_name, display_name),
          access_token=@access_token,
          refresh_token=COALESCE(@refresh_token, refresh_token),
          token_expires_at=@token_expires_at,
          refresh_expires_at=COALESCE(@refresh_expires_at, refresh_expires_at),
          scopes=COALESCE(@scopes, scopes),
          oauth_connected_at=datetime('now'),
          oauth_state=NULL,
          oauth_code_verifier=NULL,
          sync_status='authorized',
          last_error=NULL,
          updated_at=datetime('now')
      WHERE id=@id
    `).run({
      id,
      open_id: input.open_id ?? null,
      union_id: input.union_id ?? null,
      avatar_url: input.avatar_url ?? null,
      display_name: input.display_name ?? null,
      access_token: input.access_token,
      refresh_token: input.refresh_token ?? null,
      token_expires_at: isoFromNow(input.expires_in),
      refresh_expires_at: isoFromNow(input.refresh_expires_in),
      scopes: input.scope ?? null,
    });
    const account = this.findById(id);
    if (!account) throw new Error('tiktok account token save returned no row');
    return account;
  },

  saveOAuthChallenge(id: number, input: TiktokOAuthChallengeInput): TiktokAccount {
    getDb().prepare(`
      UPDATE tiktok_accounts
      SET oauth_state=@state,
          oauth_code_verifier=@code_verifier,
          updated_at=datetime('now')
      WHERE id=@id
    `).run({ id, state: input.state, code_verifier: input.code_verifier });
    const account = this.findById(id);
    if (!account) throw new Error('tiktok account challenge save returned no row');
    return account;
  },

  markSync(id: number, status: 'authorized' | 'syncing' | 'success' | 'error', error?: string | null): void {
    getDb().prepare(`
      UPDATE tiktok_accounts
      SET sync_status=@status,
          last_video_sync_at=CASE WHEN @status = 'success' THEN datetime('now') ELSE last_video_sync_at END,
          last_error=@error,
          updated_at=datetime('now')
      WHERE id=@id
    `).run({ id, status, error: error ?? null });
  },
};
