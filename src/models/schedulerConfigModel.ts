import { getDb } from '@config/database';

export interface SchedulerConfig {
  enabled: boolean;
  mode: 'weekly' | 'daily';
  day_of_week: number;  // 0=Sun, 1=Mon, ..., 6=Sat
  hour: number;         // 0-23
  minute: number;       // 0-59
  updated_at?: string;
}

export const SchedulerConfigModel = {
  get(): SchedulerConfig {
    const row = getDb()
      .prepare('SELECT * FROM scheduler_config WHERE id=1')
      .get() as any;

    if (!row) {
      return { enabled: false, mode: 'weekly', day_of_week: 1, hour: 3, minute: 0 };
    }

    return {
      enabled: !!row.enabled,
      mode: row.mode,
      day_of_week: row.day_of_week,
      hour: row.hour,
      minute: row.minute,
      updated_at: row.updated_at,
    };
  },

  update(config: Partial<SchedulerConfig>): SchedulerConfig {
    const current = this.get();
    const merged = { ...current, ...config };

    getDb().prepare(`
      INSERT INTO scheduler_config (id, enabled, mode, day_of_week, hour, minute, updated_at)
      VALUES (1, @enabled, @mode, @day_of_week, @hour, @minute, @updated_at)
      ON CONFLICT(id) DO UPDATE SET
        enabled=excluded.enabled,
        mode=excluded.mode,
        day_of_week=excluded.day_of_week,
        hour=excluded.hour,
        minute=excluded.minute,
        updated_at=excluded.updated_at
    `).run({
      enabled: merged.enabled ? 1 : 0,
      mode: merged.mode,
      day_of_week: merged.day_of_week,
      hour: merged.hour,
      minute: merged.minute,
      updated_at: new Date().toISOString(),
    });

    return this.get();
  },
};
