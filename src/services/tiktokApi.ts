import { env } from '@config/env';
import { createHash, randomBytes } from 'crypto';
import type { TiktokAccount } from '@models/tiktokAccountModel';

const AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
const API_BASE = 'https://open.tiktokapis.com/v2';
const SCOPES = ['user.info.basic', 'video.list'];

export interface TiktokTokenResponse {
  open_id: string;
  union_id?: string;
  scope: string;
  access_token: string;
  expires_in: number;
  refresh_token: string;
  refresh_expires_in: number;
  token_type: string;
}

export interface TiktokUserInfo {
  open_id: string;
  union_id?: string;
  avatar_url?: string;
  display_name?: string;
}

export interface TiktokApiVideo {
  id: string;
  create_time?: number;
  cover_image_url?: string;
  share_url?: string;
  video_description?: string;
  duration?: number;
  title?: string;
  embed_link?: string;
  like_count?: number;
  comment_count?: number;
  share_count?: number;
  view_count?: number;
}

export interface TiktokOAuthChallenge {
  state: string;
  code_verifier: string;
  code_challenge: string;
}

export function tiktokConfigured(): boolean {
  return Boolean(env.TIKTOK_CLIENT_KEY && env.TIKTOK_CLIENT_SECRET && env.TIKTOK_REDIRECT_URI);
}

function requireConfigured(): void {
  if (!tiktokConfigured()) {
    throw new Error('TikTok OAuth is not configured. Set TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, and TIKTOK_REDIRECT_URI.');
  }
}

function base64Url(input: Buffer): string {
  return input.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createTiktokOAuthChallenge(accountId: number): TiktokOAuthChallenge {
  const stateNonce = base64Url(randomBytes(18));
  const code_verifier = base64Url(randomBytes(48));
  const code_challenge = base64Url(createHash('sha256').update(code_verifier).digest());
  return {
    state: `${accountId}.${stateNonce}`,
    code_verifier,
    code_challenge,
  };
}

export function parseTiktokOAuthState(state: string): number | null {
  const [rawAccountId] = String(state || '').split('.');
  const accountId = Number(rawAccountId);
  return Number.isInteger(accountId) && accountId > 0 ? accountId : null;
}

export function buildTiktokOAuthUrl(challenge: TiktokOAuthChallenge): string {
  requireConfigured();
  const params = new URLSearchParams({
    client_key: env.TIKTOK_CLIENT_KEY,
    scope: SCOPES.join(','),
    response_type: 'code',
    redirect_uri: env.TIKTOK_REDIRECT_URI,
    state: challenge.state,
    code_challenge: challenge.code_challenge,
    code_challenge_method: 'S256',
  });
  return `${AUTH_URL}?${params.toString()}`;
}

async function tokenRequest(params: Record<string, string>): Promise<TiktokTokenResponse> {
  requireConfigured();
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
    body: new URLSearchParams({
      client_key: env.TIKTOK_CLIENT_KEY,
      client_secret: env.TIKTOK_CLIENT_SECRET,
      ...params,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    throw new Error(body.error_description || body.message || body.error || `TikTok token request failed (${res.status})`);
  }
  return body as TiktokTokenResponse;
}

export function exchangeTiktokOAuthCode(code: string, codeVerifier: string): Promise<TiktokTokenResponse> {
  return tokenRequest({
    code,
    code_verifier: codeVerifier,
    grant_type: 'authorization_code',
    redirect_uri: env.TIKTOK_REDIRECT_URI,
  });
}

export function refreshTiktokAccessToken(refreshToken: string): Promise<TiktokTokenResponse> {
  return tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
}

async function apiRequest<T>(path: string, accessToken: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  const apiError = body?.error;
  if (!res.ok || (apiError && apiError.code && apiError.code !== 'ok')) {
    throw new Error(apiError?.message || body?.message || `TikTok API request failed (${res.status})`);
  }
  return body as T;
}

export async function fetchTiktokUserInfo(accessToken: string): Promise<TiktokUserInfo> {
  const fields = 'open_id,union_id,avatar_url,display_name';
  const body = await apiRequest<{ data?: { user?: TiktokUserInfo } }>(`/user/info/?fields=${encodeURIComponent(fields)}`, accessToken);
  if (!body.data?.user) throw new Error('TikTok user info response did not include user');
  return body.data.user;
}

export async function fetchTiktokVideos(account: TiktokAccount, maxCount = 20): Promise<TiktokApiVideo[]> {
  if (!account.access_token) throw new Error('TikTok account is not authorized');
  const fields = [
    'id',
    'create_time',
    'cover_image_url',
    'share_url',
    'video_description',
    'duration',
    'title',
    'embed_link',
    'like_count',
    'comment_count',
    'share_count',
    'view_count',
  ].join(',');
  const videos: TiktokApiVideo[] = [];
  let cursor: number | undefined;
  let hasMore = true;
  while (hasMore && videos.length < maxCount) {
    const pageSize = Math.min(20, maxCount - videos.length);
    const payload: Record<string, unknown> = { max_count: pageSize };
    if (cursor != null) payload.cursor = cursor;
    const body = await apiRequest<{ data?: { videos?: TiktokApiVideo[]; cursor?: number; has_more?: boolean } }>(
      `/video/list/?fields=${encodeURIComponent(fields)}`,
      account.access_token,
      { method: 'POST', body: JSON.stringify(payload) },
    );
    videos.push(...(body.data?.videos || []));
    cursor = body.data?.cursor;
    hasMore = Boolean(body.data?.has_more && cursor != null);
  }
  return videos;
}
