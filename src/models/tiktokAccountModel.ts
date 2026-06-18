import { getDb } from '@config/database';

export interface TiktokAccount {
  id: number;
  product_id: string | null;
  display_name: string;
  source_url: string;
  handle: string | null;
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
};
