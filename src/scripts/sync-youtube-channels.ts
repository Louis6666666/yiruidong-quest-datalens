import { closeDb } from '@config/database';
import { YoutubeChannelModel } from '@models/youtubeChannelModel';
import { YoutubeVideoModel } from '@models/youtubeVideoModel';
import { fetchYoutubeDataApiVideos, youtubeDataApiConfigured } from '@services/youtubeDataApi';
import { fetchYoutubePublicVideos } from '@services/youtubePublicScraper';

function parseLimit(): number {
  const raw = process.argv.find(arg => arg.startsWith('--limit='))?.slice('--limit='.length);
  const n = Number(raw || 5000);
  return Math.max(1, Math.min(5000, Number.isFinite(n) ? n : 5000));
}

function hasPublicMetric(v: { views?: number | null; likes?: number | null; comments?: number | null }): boolean {
  return v.views != null || v.likes != null || v.comments != null;
}

async function syncChannel(channel: ReturnType<typeof YoutubeChannelModel.list>[number], limit: number) {
  const run = YoutubeChannelModel.startRun(channel.id, 'public_video_archive');
  let syncSource = 'public channel sync';
  try {
    let fetched;
    if (youtubeDataApiConfigured()) {
      const result = await fetchYoutubeDataApiVideos(channel.channel_id || channel.source_url, limit);
      fetched = result.videos;
      syncSource = 'YouTube Data API channel sync';
      YoutubeChannelModel.updateSyncIdentity(channel.id, {
        display_name: result.channel.display_name,
        channel_id: result.channel.channel_id,
        handle: result.channel.handle,
      });
    } else {
      fetched = await fetchYoutubePublicVideos(channel.source_url, limit);
    }

    const imported = fetched.map(v => YoutubeVideoModel.upsertImported({
      product_id: channel.product_id,
      youtube_channel_id: channel.id,
      video_id: v.video_id,
      title: v.title,
      url: v.url,
      channel: v.channel || channel.display_name,
      video_type: channel.video_type,
      published_at: v.published_at,
      thumbnail_url: v.thumbnail_url,
      duration_seconds: v.duration_seconds,
      source_url: channel.source_url,
      metric_date: new Date().toISOString().slice(0, 10),
      source: 'public_estimate',
      source_detail: syncSource,
      views: v.views,
      likes: v.likes,
      comments: v.comments,
    }));

    const finished = YoutubeChannelModel.finishRun(run.id, {
      status: 'success',
      videos_seen: fetched.length,
      videos_imported: imported.length,
      metrics_written: fetched.filter(hasPublicMetric).length,
    });
    return { channel: channel.display_name, status: finished.status, fetched: fetched.length, imported: imported.length };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    YoutubeChannelModel.finishRun(run.id, { status: 'error', error: message });
    return { channel: channel.display_name, status: 'error', error: message };
  }
}

async function main() {
  const limit = parseLimit();
  const channels = YoutubeChannelModel.list().filter(channel => channel.sync_enabled);
  const results = [];
  for (const channel of channels) {
    results.push(await syncChannel(channel, limit));
  }
  const counts = YoutubeChannelModel.list().map(channel => ({
    id: channel.id,
    channel: channel.display_name,
    video_count: channel.video_count,
    latest_video_at: channel.latest_video_at,
  }));
  console.log(JSON.stringify({ ok: results.every(r => r.status !== 'error'), limit, results, counts }, null, 2));
}

main()
  .catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(() => closeDb());
