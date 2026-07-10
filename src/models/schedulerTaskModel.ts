import { getDb } from '@config/database';

export type Granularity = 'weekly' | 'monthly' | 'daily_funnel' | 'daily_funnel_last_touch';
export type Cadence = 'daily' | 'weekly' | 'monthly';

export interface SchedulerTask {
  id: number;
  granularity: Granularity;
  cadence: Cadence;
  day_of_week: number | null;   // 0..6 (Sun..Sat) when cadence='weekly'
  day_of_month: number | null;  // 1..31 when cadence='monthly'
  hour: number;
  minute: number;
  enabled: number;              // 0 | 1
  label: string | null;
  last_run_at: string | null;
  last_run_status: string | null;
  last_run_detail: string | null;
  created_at: string;
  updated_at: string;
}

export interface SchedulerTaskInput {
  granularity: Granularity;
  cadence: Cadence;
  day_of_week?: number | null;
  day_of_month?: number | null;
  hour: number;
  minute: number;
  enabled?: number;
  label?: string | null;
}

function normalize(input: SchedulerTaskInput): Record<string, any> {
  return {
    granularity: input.granularity,
    cadence: input.cadence,
    day_of_week: input.cadence === 'weekly' ? (input.day_of_week ?? 1) : null,
    day_of_month: input.cadence === 'monthly' ? (input.day_of_month ?? 1) : null,
    hour: input.hour,
    minute: input.minute,
    enabled: input.enabled ?? 1,
    label: input.label ?? null,
  };
}

export const SchedulerTaskModel = {
  list(): SchedulerTask[] {
    return getDb()
      .prepare('SELECT * FROM scheduler_tasks ORDER BY granularity, cadence, hour, minute, id')
      .all() as SchedulerTask[];
  },

  listEnabled(): SchedulerTask[] {
    return getDb()
      .prepare('SELECT * FROM scheduler_tasks WHERE enabled=1 ORDER BY granularity, cadence, hour, minute, id')
      .all() as SchedulerTask[];
  },

  findById(id: number): SchedulerTask | undefined {
    return getDb()
      .prepare('SELECT * FROM scheduler_tasks WHERE id=?')
      .get(id) as SchedulerTask | undefined;
  },

  count(): number {
    const row = getDb()
      .prepare('SELECT COUNT(*) AS n FROM scheduler_tasks')
      .get() as { n: number };
    return row.n;
  },

  create(input: SchedulerTaskInput): SchedulerTask {
    const data = normalize(input);
    const info = getDb()
      .prepare(`
        INSERT INTO scheduler_tasks
          (granularity, cadence, day_of_week, day_of_month, hour, minute, enabled, label)
        VALUES
          (@granularity, @cadence, @day_of_week, @day_of_month, @hour, @minute, @enabled, @label)
      `)
      .run(data);
    return this.findById(info.lastInsertRowid as number)!;
  },

  update(id: number, input: Partial<SchedulerTaskInput>): SchedulerTask | undefined {
    const existing = this.findById(id);
    if (!existing) return undefined;
    const merged: SchedulerTaskInput = {
      granularity: input.granularity ?? existing.granularity,
      cadence: input.cadence ?? existing.cadence,
      day_of_week: input.day_of_week ?? existing.day_of_week,
      day_of_month: input.day_of_month ?? existing.day_of_month,
      hour: input.hour ?? existing.hour,
      minute: input.minute ?? existing.minute,
      enabled: input.enabled ?? existing.enabled,
      label: input.label ?? existing.label,
    };
    const data = normalize(merged);
    getDb()
      .prepare(`
        UPDATE scheduler_tasks SET
          granularity=@granularity, cadence=@cadence,
          day_of_week=@day_of_week, day_of_month=@day_of_month,
          hour=@hour, minute=@minute,
          enabled=@enabled, label=@label,
          updated_at=datetime('now')
        WHERE id=@id
      `)
      .run({ ...data, id });
    return this.findById(id);
  },

  delete(id: number): boolean {
    const info = getDb().prepare('DELETE FROM scheduler_tasks WHERE id=?').run(id);
    return info.changes > 0;
  },

  recordRun(id: number, status: string, detail?: string): void {
    getDb()
      .prepare(`
        UPDATE scheduler_tasks SET
          last_run_at=datetime('now'), last_run_status=?, last_run_detail=?,
          updated_at=datetime('now')
        WHERE id=?
      `)
      .run(status, detail ?? null, id);
  },
};
