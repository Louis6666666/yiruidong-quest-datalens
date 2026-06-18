import { env } from '@config/env';
import { YoutubeOAuthModel } from '@models/youtubeOAuthModel';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ANALYTICS_URL = 'https://youtubeanalytics.googleapis.com/v2/reports';
const SCOPES = [
  'https://www.googleapis.com/auth/yt-analytics.readonly',
  'https://www.googleapis.com/auth/youtube.readonly',
];

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface AnalyticsResponse {
  columnHeaders?: { name: string }[];
  rows?: unknown[][];
  error?: { message?: string };
}

export interface YoutubeDailyAnalyticsRow {
  date: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  subscribers: number | null;
  avg_view_duration_sec: number | null;
  retention_rate: number | null;
}

export interface YoutubeChannelDailyAudienceRow {
  date: string;
  subscribers: number | null;
}

export function youtubeAnalyticsConfigured(): boolean {
  return Boolean(env.YOUTUBE_OAUTH_CLIENT_ID && env.YOUTUBE_OAUTH_CLIENT_SECRET && env.YOUTUBE_OAUTH_REDIRECT_URI);
}

export function youtubeAnalyticsAuthorized(channelId: number): boolean {
  return Boolean(YoutubeOAuthModel.get(channelId)?.refresh_token);
}

export function buildYoutubeOAuthUrl(channelId: number): string {
  if (!youtubeAnalyticsConfigured()) throw new Error('YouTube OAuth client is not configured');
  const url = new URL(AUTH_URL);
  url.searchParams.set('client_id', env.YOUTUBE_OAUTH_CLIENT_ID);
  url.searchParams.set('redirect_uri', env.YOUTUBE_OAUTH_REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', SCOPES.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', String(channelId));
  return url.toString();
}

async function postToken(params: Record<string, string>): Promise<TokenResponse> {
  const body = new URLSearchParams({
    client_id: env.YOUTUBE_OAUTH_CLIENT_ID,
    client_secret: env.YOUTUBE_OAUTH_CLIENT_SECRET,
    ...params,
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json().catch(() => ({})) as TokenResponse;
  if (!res.ok) throw new Error(json.error_description || json.error || `OAuth token HTTP ${res.status}`);
  return json;
}

export async function exchangeYoutubeOAuthCode(code: string, channelId: number) {
  if (!youtubeAnalyticsConfigured()) throw new Error('YouTube OAuth client is not configured');
  const token = await postToken({
    code,
    redirect_uri: env.YOUTUBE_OAUTH_REDIRECT_URI,
    grant_type: 'authorization_code',
  });
  return YoutubeOAuthModel.upsert({
    channel_id: channelId,
    access_token: token.access_token ?? null,
    refresh_token: token.refresh_token ?? null,
    scope: token.scope ?? null,
    token_type: token.token_type ?? null,
    expiry_date: token.expires_in ? Date.now() + token.expires_in * 1000 : null,
  });
}

async function getAccessToken(channelId: number): Promise<string> {
  const stored = YoutubeOAuthModel.get(channelId);
  if (!stored?.refresh_token) throw new Error('YouTube Analytics is not authorized');
  if (stored.access_token && stored.expiry_date && stored.expiry_date > Date.now() + 60_000) return stored.access_token;
  const token = await postToken({
    refresh_token: stored.refresh_token,
    grant_type: 'refresh_token',
  });
  const updated = YoutubeOAuthModel.upsert({
    channel_id: channelId,
    access_token: token.access_token ?? null,
    refresh_token: token.refresh_token ?? stored.refresh_token,
    scope: token.scope ?? stored.scope,
    token_type: token.token_type ?? stored.token_type,
    expiry_date: token.expires_in ? Date.now() + token.expires_in * 1000 : null,
  });
  if (!updated.access_token) throw new Error('YouTube OAuth refresh returned no access token');
  return updated.access_token;
}

export async function fetchVideoDailyAnalytics(channelId: number, videoId: string, startDate: string, endDate: string): Promise<YoutubeDailyAnalyticsRow[]> {
  const accessToken = await getAccessToken(channelId);
  const url = new URL(ANALYTICS_URL);
  url.searchParams.set('ids', 'channel==MINE');
  url.searchParams.set('startDate', startDate);
  url.searchParams.set('endDate', endDate);
  url.searchParams.set('metrics', 'views,likes,comments,shares,subscribersGained,averageViewDuration,averageViewPercentage');
  url.searchParams.set('dimensions', 'day');
  url.searchParams.set('filters', `video==${videoId}`);
  url.searchParams.set('sort', 'day');

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const json = await res.json().catch(() => ({})) as AnalyticsResponse;
  if (!res.ok) throw new Error(json.error?.message || `YouTube Analytics HTTP ${res.status}`);
  const headers = (json.columnHeaders || []).map(h => h.name);
  const index = (name: string) => headers.indexOf(name);
  return (json.rows || []).map(row => ({
    date: String(row[index('day')]),
    views: numberAt(row, index('views')),
    likes: numberAt(row, index('likes')),
    comments: numberAt(row, index('comments')),
    shares: numberAt(row, index('shares')),
    subscribers: numberAt(row, index('subscribersGained')),
    avg_view_duration_sec: numberAt(row, index('averageViewDuration')),
    retention_rate: numberAt(row, index('averageViewPercentage')),
  }));
}

export async function fetchChannelDailyAudience(channelId: number, startDate: string, endDate: string): Promise<YoutubeChannelDailyAudienceRow[]> {
  const accessToken = await getAccessToken(channelId);
  const url = new URL(ANALYTICS_URL);
  url.searchParams.set('ids', 'channel==MINE');
  url.searchParams.set('startDate', startDate);
  url.searchParams.set('endDate', endDate);
  url.searchParams.set('metrics', 'subscribersGained');
  url.searchParams.set('dimensions', 'day');
  url.searchParams.set('sort', 'day');

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const json = await res.json().catch(() => ({})) as AnalyticsResponse;
  if (!res.ok) throw new Error(json.error?.message || `YouTube Analytics HTTP ${res.status}`);
  const headers = (json.columnHeaders || []).map(h => h.name);
  const index = (name: string) => headers.indexOf(name);
  return (json.rows || []).map(row => ({
    date: String(row[index('day')]),
    subscribers: numberAt(row, index('subscribersGained')),
  }));
}

function numberAt(row: unknown[], idx: number): number | null {
  if (idx < 0) return null;
  const n = Number(row[idx]);
  return Number.isFinite(n) ? n : null;
}
