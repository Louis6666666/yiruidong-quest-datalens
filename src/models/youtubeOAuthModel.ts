import { getDb } from '@config/database';

export interface YoutubeOAuthToken {
  id: number;
  channel_id: number;
  access_token: string | null;
  refresh_token: string | null;
  scope: string | null;
  token_type: string | null;
  expiry_date: number | null;
  created_at: string;
  updated_at: string;
}

export interface YoutubeOAuthTokenInput {
  channel_id: number;
  access_token?: string | null;
  refresh_token?: string | null;
  scope?: string | null;
  token_type?: string | null;
  expiry_date?: number | null;
}

export const YoutubeOAuthModel = {
  get(channelId: number): YoutubeOAuthToken | null {
    return getDb().prepare('SELECT * FROM youtube_oauth_tokens WHERE channel_id = ?').get(channelId) as YoutubeOAuthToken | undefined ?? null;
  },

  upsert(input: YoutubeOAuthTokenInput): YoutubeOAuthToken {
    const existing = this.get(input.channel_id);
    getDb().prepare(`
      INSERT INTO youtube_oauth_tokens
        (channel_id, access_token, refresh_token, scope, token_type, expiry_date)
      VALUES
        (@channel_id, @access_token, @refresh_token, @scope, @token_type, @expiry_date)
      ON CONFLICT(channel_id) DO UPDATE SET
        access_token=COALESCE(excluded.access_token, youtube_oauth_tokens.access_token),
        refresh_token=COALESCE(excluded.refresh_token, youtube_oauth_tokens.refresh_token),
        scope=COALESCE(excluded.scope, youtube_oauth_tokens.scope),
        token_type=COALESCE(excluded.token_type, youtube_oauth_tokens.token_type),
        expiry_date=COALESCE(excluded.expiry_date, youtube_oauth_tokens.expiry_date),
        updated_at=datetime('now')
    `).run({
      channel_id: input.channel_id,
      access_token: input.access_token ?? null,
      refresh_token: input.refresh_token ?? existing?.refresh_token ?? null,
      scope: input.scope ?? null,
      token_type: input.token_type ?? null,
      expiry_date: input.expiry_date ?? null,
    });
    const token = this.get(input.channel_id);
    if (!token) throw new Error('youtube oauth token upsert returned no row');
    return token;
  },

  listAuthorizedChannelIds(): number[] {
    return getDb().prepare(`
      SELECT channel_id FROM youtube_oauth_tokens
      WHERE refresh_token IS NOT NULL
      ORDER BY channel_id
    `).all().map((r: any) => Number(r.channel_id));
  },

  clear(channelId: number): boolean {
    const info = getDb().prepare('DELETE FROM youtube_oauth_tokens WHERE channel_id = ?').run(channelId);
    return info.changes > 0;
  },
};
