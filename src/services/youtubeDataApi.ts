import { env } from '@config/env';
import { type YoutubePublicVideo } from './youtubePublicScraper';

const API_BASE = 'https://www.googleapis.com/youtube/v3';

interface YoutubeApiListResponse<T> {
  items?: T[];
  nextPageToken?: string;
  error?: { message?: string };
}

interface YoutubeApiChannel {
  id: string;
  snippet?: {
    title?: string;
    customUrl?: string;
  };
  contentDetails?: {
    relatedPlaylists?: {
      uploads?: string;
    };
  };
}

interface YoutubeApiPlaylistItem {
  snippet?: {
    title?: string;
    channelTitle?: string;
    publishedAt?: string;
    thumbnails?: Record<string, { url?: string; width?: number; height?: number }>;
    resourceId?: {
      videoId?: string;
    };
  };
}

interface YoutubeApiVideo {
  id: string;
  snippet?: {
    title?: string;
    channelTitle?: string;
    publishedAt?: string;
    thumbnails?: Record<string, { url?: string; width?: number; height?: number }>;
  };
  contentDetails?: {
    duration?: string;
  };
  statistics?: {
    viewCount?: string;
    likeCount?: string;
    commentCount?: string;
  };
}

export interface YoutubeDataApiChannelInfo {
  channel_id: string;
  display_name: string | null;
  handle: string | null;
  uploads_playlist_id: string;
}

export interface YoutubeDataApiVideoResult {
  channel: YoutubeDataApiChannelInfo;
  videos: YoutubePublicVideo[];
}

export function youtubeDataApiConfigured(): boolean {
  return Boolean(env.YOUTUBE_API_KEY);
}

function normalizeSourceUrl(input: string): string {
  const s = input.trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('@')) return `https://www.youtube.com/${s}`;
  if (/^[\w.-]+$/.test(s)) return `https://www.youtube.com/@${s}`;
  return s;
}

function parseChannelIdentity(input: string): { channelId?: string; handle?: string; username?: string } {
  const s = input.trim();
  if (/^UC[\w-]{20,}$/.test(s)) return { channelId: s };
  if (s.startsWith('@')) return { handle: s };
  try {
    const url = new URL(normalizeSourceUrl(s));
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'channel' && parts[1]) return { channelId: parts[1] };
    if (parts[0]?.startsWith('@')) return { handle: parts[0] };
    if (parts[0] === 'user' && parts[1]) return { username: parts[1] };
    if (parts[0] === 'c' && parts[1]) return { handle: `@${parts[1]}` };
  } catch {
    return {};
  }
  return {};
}

async function apiGet<T>(path: string, params: Record<string, string | number | undefined>): Promise<T> {
  if (!env.YOUTUBE_API_KEY) throw new Error('YOUTUBE_API_KEY is not configured');
  const url = new URL(`${API_BASE}/${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== '') url.searchParams.set(key, String(value));
  }
  url.searchParams.set('key', env.YOUTUBE_API_KEY);
  const res = await fetch(url);
  const body = await res.json().catch(() => ({})) as YoutubeApiListResponse<unknown>;
  if (!res.ok) throw new Error(body.error?.message || `YouTube Data API HTTP ${res.status}`);
  return body as T;
}

async function resolveChannel(input: string): Promise<YoutubeDataApiChannelInfo> {
  const identity = parseChannelIdentity(input);
  const baseParams = { part: 'snippet,contentDetails', maxResults: 1 };
  let body: YoutubeApiListResponse<YoutubeApiChannel>;

  if (identity.channelId) {
    body = await apiGet('channels', { ...baseParams, id: identity.channelId });
  } else if (identity.handle) {
    body = await apiGet('channels', { ...baseParams, forHandle: identity.handle });
  } else if (identity.username) {
    body = await apiGet('channels', { ...baseParams, forUsername: identity.username });
  } else {
    throw new Error('Could not resolve channel identity for YouTube Data API');
  }

  const channel = body.items?.[0];
  const uploads = channel?.contentDetails?.relatedPlaylists?.uploads;
  if (!channel?.id || !uploads) throw new Error('YouTube Data API did not return an uploads playlist');
  return {
    channel_id: channel.id,
    display_name: channel.snippet?.title || null,
    handle: channel.snippet?.customUrl || identity.handle || null,
    uploads_playlist_id: uploads,
  };
}

function bestThumbnail(thumbnails: Record<string, { url?: string; width?: number; height?: number }> | undefined): string | null {
  if (!thumbnails) return null;
  const ranked = Object.values(thumbnails)
    .filter(t => t.url)
    .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0));
  return ranked[0]?.url || null;
}

function parseIsoDurationSeconds(input: string | undefined): number | null {
  if (!input) return null;
  const m = input.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const minutes = Number(m[3] || 0);
  const seconds = Number(m[4] || 0);
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

async function listUploadVideoIds(uploadsPlaylistId: string, limit: number): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  while (ids.length < limit) {
    const body = await apiGet<YoutubeApiListResponse<YoutubeApiPlaylistItem>>('playlistItems', {
      part: 'snippet',
      playlistId: uploadsPlaylistId,
      maxResults: Math.min(50, limit - ids.length),
      pageToken,
    });
    for (const item of body.items || []) {
      const videoId = item.snippet?.resourceId?.videoId;
      if (videoId) ids.push(videoId);
    }
    pageToken = body.nextPageToken;
    if (!pageToken || !(body.items || []).length) break;
  }
  return ids;
}

async function listVideoDetails(videoIds: string[]): Promise<YoutubeApiVideo[]> {
  const videos: YoutubeApiVideo[] = [];
  for (let i = 0; i < videoIds.length; i += 50) {
    const chunk = videoIds.slice(i, i + 50);
    const body = await apiGet<YoutubeApiListResponse<YoutubeApiVideo>>('videos', {
      part: 'snippet,contentDetails,statistics',
      id: chunk.join(','),
      maxResults: 50,
    });
    videos.push(...(body.items || []));
  }
  return videos;
}

export async function fetchYoutubeDataApiVideos(input: string, limit = 5000): Promise<YoutubeDataApiVideoResult> {
  const channel = await resolveChannel(input);
  const ids = await listUploadVideoIds(channel.uploads_playlist_id, Math.max(1, Math.min(5000, limit)));
  const details = await listVideoDetails(ids);
  const byId = new Map(details.map(v => [v.id, v]));
  const videos: YoutubePublicVideo[] = ids
    .map(id => byId.get(id))
    .filter((v): v is YoutubeApiVideo => Boolean(v))
    .map(v => ({
      video_id: v.id,
      title: v.snippet?.title || v.id,
      url: `https://www.youtube.com/watch?v=${v.id}`,
      channel: v.snippet?.channelTitle || channel.display_name,
      published_at: (v.snippet?.publishedAt || new Date().toISOString()).slice(0, 10),
      thumbnail_url: bestThumbnail(v.snippet?.thumbnails),
      duration_seconds: parseIsoDurationSeconds(v.contentDetails?.duration),
      views: v.statistics?.viewCount != null ? Number(v.statistics.viewCount) : null,
      likes: v.statistics?.likeCount != null ? Number(v.statistics.likeCount) : null,
      comments: v.statistics?.commentCount != null ? Number(v.statistics.commentCount) : null,
    }));
  return { channel, videos };
}
