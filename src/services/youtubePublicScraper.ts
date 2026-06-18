import https from 'https';
import { URL } from 'url';

export interface YoutubePublicVideo {
  video_id: string;
  title: string;
  url: string;
  channel: string | null;
  published_at: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  views: number | null;
  likes?: number | null;
  comments?: number | null;
}

function fetchText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 QuestDataLens/1.0',
        'accept-language': 'en-US,en;q=0.9',
      },
      timeout: 20000,
    }, res => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        fetchText(new URL(res.headers.location, url).toString()).then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        reject(new Error(`YouTube HTTP ${status}`));
        res.resume();
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve(body));
    });
    req.on('timeout', () => req.destroy(new Error('YouTube request timeout')));
    req.on('error', reject);
  });
}

function normalizeSourceUrl(input: string): string {
  const s = input.trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('@')) return `https://www.youtube.com/${s}`;
  if (/^[\w.-]+$/.test(s)) return `https://www.youtube.com/@${s}`;
  return s;
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function firstMatch(text: string, re: RegExp): string | null {
  const m = text.match(re);
  return m ? unescapeHtml(m[1]) : null;
}

export function extractVideoId(input: string): string | null {
  try {
    const url = new URL(normalizeSourceUrl(input));
    if (url.hostname.includes('youtu.be')) return url.pathname.split('/').filter(Boolean)[0] || null;
    if (url.searchParams.get('v')) return url.searchParams.get('v');
    const parts = url.pathname.split('/').filter(Boolean);
    const idx = parts.findIndex(p => p === 'shorts' || p === 'embed' || p === 'live');
    if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];
  } catch {
    if (/^[\w-]{11}$/.test(input)) return input;
  }
  return null;
}

function parseJsonAfter(html: string, marker: string): any | null {
  const start = html.indexOf(marker);
  if (start < 0) return null;
  const jsonStart = html.indexOf('{', start);
  if (jsonStart < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = jsonStart; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(html.slice(jsonStart, i + 1));
    }
  }
  return null;
}

function walk(obj: any, visit: (x: any) => void) {
  if (!obj || typeof obj !== 'object') return;
  visit(obj);
  if (Array.isArray(obj)) {
    for (const x of obj) walk(x, visit);
    return;
  }
  for (const x of Object.values(obj)) walk(x, visit);
}

function textFromRuns(x: any): string | null {
  if (!x) return null;
  if (typeof x.simpleText === 'string') return x.simpleText;
  if (Array.isArray(x.runs)) return x.runs.map((r: any) => r.text || '').join('').trim() || null;
  return null;
}

function parseCompactCount(s: string | null): number | null {
  if (!s) return null;
  const normalized = s.replace(/,/g, '').replace(/\s+views?/i, '').trim();
  const m = normalized.match(/^([\d.]+)\s*(K|M|B|thousand|million|billion)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const key = (m[2] || '').toLowerCase();
  const mult = ({ k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9, billion: 1e9 } as Record<string, number>)[key] || 1;
  return Math.round(n * mult);
}

function parseDurationSeconds(s: string | null): number | null {
  if (!s) return null;
  const parts = s.split(':').map(p => Number(p));
  if (parts.some(p => !Number.isFinite(p))) return null;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function parsePublishedText(s: string | null): string | null {
  if (!s) return null;
  const now = new Date();
  const lower = s.toLowerCase();
  const n = Number(lower.match(/(\d+)/)?.[1] || 0);
  if (!n) return null;
  const d = new Date(now);
  if (lower.includes('year')) d.setFullYear(d.getFullYear() - n);
  else if (lower.includes('month')) d.setMonth(d.getMonth() - n);
  else if (lower.includes('week')) d.setDate(d.getDate() - n * 7);
  else if (lower.includes('day')) d.setDate(d.getDate() - n);
  else if (lower.includes('hour') || lower.includes('minute')) return now.toISOString().slice(0, 10);
  else return null;
  return d.toISOString().slice(0, 10);
}

async function fetchYoutubeChannelVideosFromPage(input: string, limit = 25): Promise<YoutubePublicVideo[]> {
  const normalized = normalizeSourceUrl(input).replace(/\/$/, '');
  const videosUrl = normalized.includes('/videos') ? normalized : `${normalized}/videos`;
  const html = await fetchText(videosUrl);
  const initial = parseJsonAfter(html, 'var ytInitialData =')
    || parseJsonAfter(html, 'window["ytInitialData"] =')
    || parseJsonAfter(html, 'ytInitialData =');
  const channelName = firstMatch(html, /<meta property="og:title" content="([^"]+)"/)
    || firstMatch(html, /"channelMetadataRenderer":\{"title":"([^"]+)"/)
    || firstMatch(html, /<title>([^<]+)<\/title>/)?.replace(/ - YouTube$/, '')
    || null;
  const byId = new Map<string, YoutubePublicVideo>();
  walk(initial, x => {
    const r = x.richItemRenderer?.content?.videoRenderer || x.videoRenderer;
    if (r?.videoId && !byId.has(r.videoId)) {
      const meta = Array.isArray(r.metadataLine?.metadataLineRenderer?.items)
        ? r.metadataLine.metadataLineRenderer.items.map((i: any) => textFromRuns(i.lineItemRenderer?.text)).filter(Boolean)
        : [];
      const title = textFromRuns(r.title) || r.videoId;
      const published = parsePublishedText(meta.find((m: string) => /ago$/i.test(m)) || null) || new Date().toISOString().slice(0, 10);
      const viewText = meta.find((m: string) => /views?/i.test(m)) || null;
      byId.set(r.videoId, {
        video_id: r.videoId,
        title,
        url: `https://www.youtube.com/watch?v=${r.videoId}`,
        channel: channelName,
        published_at: published,
        thumbnail_url: r.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null,
        duration_seconds: null,
        views: parseCompactCount(viewText),
      });
    }

    const lockup = x.richItemRenderer?.content?.lockupViewModel || x.lockupViewModel;
    const videoId = lockup
      ? firstMatch(JSON.stringify(lockup), /\/vi\/([^/"?]{11})\//)
        || firstMatch(JSON.stringify(lockup), /"videoId":"([^"]{11})"/)
      : null;
    if (lockup && videoId && !byId.has(videoId)) {
      const metadataRows = lockup.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows;
      const metadataParts = Array.isArray(metadataRows)
        ? metadataRows.flatMap((row: any) => Array.isArray(row.metadataParts) ? row.metadataParts : [])
        : [];
      const meta = metadataParts.map((part: any) => part.text?.content || part.text?.accessibilityLabel).filter(Boolean);
      const title = lockup.metadata?.lockupMetadataViewModel?.title?.content || videoId;
      const thumb = lockup.contentImage?.thumbnailViewModel?.image?.sources?.slice(-1)?.[0]?.url || null;
      const durationText = firstMatch(JSON.stringify(lockup.contentImage || {}), /"text":"(\d(?::\d{2})+)"/);
      const published = parsePublishedText(meta.find((m: string) => /ago$/i.test(m)) || null) || new Date().toISOString().slice(0, 10);
      const viewText = meta.find((m: string) => /views?/i.test(m)) || null;
      byId.set(videoId, {
        video_id: videoId,
        title,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        channel: channelName,
        published_at: published,
        thumbnail_url: thumb,
        duration_seconds: parseDurationSeconds(durationText),
        views: parseCompactCount(viewText),
      });
    }

    const shorts = x.richItemRenderer?.content?.shortsLockupViewModel || x.shortsLockupViewModel;
    const shortsVideoId = shorts?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId
      || firstMatch(JSON.stringify(shorts || {}), /"videoId":"([^"]{11})"/);
    if (!shorts || !shortsVideoId || byId.has(shortsVideoId)) return;

    const accessibilityText = typeof shorts.accessibilityText === 'string' ? shorts.accessibilityText : '';
    const shortsTitle = accessibilityText
      ? accessibilityText.replace(/,\s*[\d.,]+\s*(?:thousand|million|billion)?\s*views?.*$/i, '').trim()
      : shortsVideoId;
    const views = parseCompactCount(firstMatch(accessibilityText, /,\s*([\d.,]+\s*(?:thousand|million|billion|K|M|B)?\s*views?)/i));
    const shortsThumb = shorts.onTap?.innertubeCommand?.reelWatchEndpoint?.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null;
    byId.set(shortsVideoId, {
      video_id: shortsVideoId,
      title: shortsTitle,
      url: `https://www.youtube.com/shorts/${shortsVideoId}`,
      channel: channelName,
      published_at: new Date().toISOString().slice(0, 10),
      thumbnail_url: shortsThumb,
      duration_seconds: null,
      views,
    });
  });
  if (byId.size) return [...byId.values()].slice(0, limit);

  const ids = [...new Set([...html.matchAll(/"videoId":"([^"]{11})"/g)].map(m => m[1]))].slice(0, limit);
  const out: YoutubePublicVideo[] = [];
  for (const id of ids) {
    try {
      out.push(await fetchYoutubeVideo(`https://www.youtube.com/watch?v=${id}`));
    } catch {
      out.push({
        video_id: id,
        title: id,
        url: `https://www.youtube.com/watch?v=${id}`,
        channel: null,
        published_at: new Date().toISOString().slice(0, 10),
        thumbnail_url: null,
        duration_seconds: null,
        views: null,
      });
    }
  }
  return out;
}

export async function fetchYoutubeVideo(input: string): Promise<YoutubePublicVideo> {
  const videoId = extractVideoId(input);
  if (!videoId) throw new Error('Could not extract YouTube video id');
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const html = await fetchText(url);
  const player = parseJsonAfter(html, 'ytInitialPlayerResponse');
  const details = player?.videoDetails || {};
  const micro = player?.microformat?.playerMicroformatRenderer || {};
  const title = details.title
    || micro.title?.simpleText
    || firstMatch(html, /<meta property="og:title" content="([^"]+)"/)
    || firstMatch(html, /<title>([^<]+)<\/title>/)?.replace(/ - YouTube$/, '');
  const channel = details.author || micro.ownerChannelName || null;
  const published = micro.publishDate
    || micro.uploadDate
    || firstMatch(html, /"publishDate":"([^"]+)"/)
    || firstMatch(html, /"datePublished":"([^"]+)"/);
  const thumb = micro.thumbnail?.thumbnails?.slice(-1)?.[0]?.url
    || details.thumbnail?.thumbnails?.slice(-1)?.[0]?.url
    || firstMatch(html, /<meta property="og:image" content="([^"]+)"/);
  const views = details.viewCount != null ? Number(details.viewCount) : null;
  const duration = details.lengthSeconds != null ? Number(details.lengthSeconds) : null;

  if (!title || !published) throw new Error('Could not parse public YouTube video metadata');
  return {
    video_id: videoId,
    title,
    url,
    channel,
    published_at: String(published).slice(0, 10),
    thumbnail_url: thumb || null,
    duration_seconds: Number.isFinite(duration) ? duration : null,
    views: Number.isFinite(views) ? views : null,
  };
}

async function resolveChannelId(input: string): Promise<string> {
  const normalized = normalizeSourceUrl(input);
  const url = new URL(normalized);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'channel' && parts[1]) return parts[1];
  const html = await fetchText(normalized);
  const canonical = firstMatch(html, /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/([^"]+)"/);
  if (canonical) return canonical;
  const external = firstMatch(html, /"externalId":"([^"]+)"/);
  if (external) return external;
  throw new Error('Could not resolve YouTube channel id');
}

export async function fetchYoutubeChannelVideos(input: string, limit = 25): Promise<YoutubePublicVideo[]> {
  const channelId = await resolveChannelId(input);
  let pageVideos: YoutubePublicVideo[] = [];
  try {
    pageVideos = await fetchYoutubeChannelVideosFromPage(input, limit);
  } catch {
    pageVideos = [];
  }
  let xml: string;
  try {
    xml = await fetchText(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`);
  } catch {
    return pageVideos;
  }
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, limit);
  const out: YoutubePublicVideo[] = [...pageVideos];
  const seen = new Set(out.map(v => v.video_id));
  for (const entry of entries) {
    const body = entry[1];
    const id = firstMatch(body, /<yt:videoId>([^<]+)<\/yt:videoId>/);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const videoUrl = `https://www.youtube.com/watch?v=${id}`;
    try {
      out.push(await fetchYoutubeVideo(videoUrl));
    } catch {
      const title = firstMatch(body, /<title>([^<]+)<\/title>/) || id;
      const published = firstMatch(body, /<published>([^<]+)<\/published>/)?.slice(0, 10)
        || new Date().toISOString().slice(0, 10);
      const channel = firstMatch(body, /<name>([^<]+)<\/name>/);
      out.push({
        video_id: id,
        title,
        url: videoUrl,
        channel,
        published_at: published,
        thumbnail_url: null,
        duration_seconds: null,
        views: null,
      });
    }
  }
  return out.slice(0, limit);
}

export async function fetchYoutubePublicVideos(input: string, limit = 25): Promise<YoutubePublicVideo[]> {
  if (extractVideoId(input)) return [await fetchYoutubeVideo(input)];
  return fetchYoutubeChannelVideos(input, limit);
}
