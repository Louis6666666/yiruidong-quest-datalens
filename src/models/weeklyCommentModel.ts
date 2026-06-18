import { getDb } from '@config/database';

export type CommentDimensionType = 'total' | 'surface' | 'revenue_component' | 'product' | 'event' | 'custom';
export type CommentProblemType = 'growth' | 'decline' | 'anomaly' | 'promotion_effect' | 'advertising_effect' | 'release_effect' | 'other';

export interface WeeklyComment {
  id: number;
  product_id: string;
  week_start: string;
  week_end: string;
  metric_key: string;
  dimension_type: CommentDimensionType;
  dimension_value: string;
  problem_type: CommentProblemType;
  comment_text: string;
  data_value: number | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  author_email?: string | null;
  author_name?: string | null;
}

export interface WeeklyCommentInput {
  product_id: string;
  week_start: string;
  week_end: string;
  metric_key: string;
  dimension_type: CommentDimensionType;
  dimension_value: string;
  problem_type: CommentProblemType;
  comment_text: string;
  data_value?: number | null;
  created_by?: number | null;
}

export const COMMENT_DIMENSION_TYPES: CommentDimensionType[] = ['total', 'surface', 'revenue_component', 'product', 'event', 'custom'];
export const COMMENT_PROBLEM_TYPES: CommentProblemType[] = ['growth', 'decline', 'anomaly', 'promotion_effect', 'advertising_effect', 'release_effect', 'other'];

const SELECT_WITH_AUTHOR = `
  SELECT c.*,
         u.email AS author_email,
         u.display_name AS author_name
  FROM weekly_comments c
  LEFT JOIN users u ON u.id = c.created_by
`;

export const WeeklyCommentModel = {
  list(filters: {
    productId?: string;
    weekEnd?: string;
    metricKey?: string;
    dimensionType?: string;
    dimensionValue?: string;
    limit?: number;
  } = {}): WeeklyComment[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filters.productId) { where.push('c.product_id = ?'); params.push(filters.productId); }
    if (filters.weekEnd) { where.push('c.week_end = ?'); params.push(filters.weekEnd); }
    if (filters.metricKey) { where.push('c.metric_key = ?'); params.push(filters.metricKey); }
    if (filters.dimensionType) { where.push('c.dimension_type = ?'); params.push(filters.dimensionType); }
    if (filters.dimensionValue) { where.push('c.dimension_value = ?'); params.push(filters.dimensionValue); }
    const sql = `${SELECT_WITH_AUTHOR}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY c.week_end DESC, c.product_id ASC, c.created_at DESC
      LIMIT ?`;
    params.push(Math.min(Math.max(filters.limit ?? 200, 1), 1000));
    return getDb().prepare(sql).all(...params) as WeeklyComment[];
  },

  findById(id: number): WeeklyComment | null {
    return getDb().prepare(`${SELECT_WITH_AUTHOR} WHERE c.id = ?`).get(id) as WeeklyComment | undefined ?? null;
  },

  create(input: WeeklyCommentInput): WeeklyComment {
    const info = getDb().prepare(`
      INSERT INTO weekly_comments
        (product_id, week_start, week_end, metric_key, dimension_type, dimension_value,
         problem_type, comment_text, data_value, created_by)
      VALUES
        (@product_id, @week_start, @week_end, @metric_key, @dimension_type, @dimension_value,
         @problem_type, @comment_text, @data_value, @created_by)
    `).run({
      ...input,
      data_value: input.data_value ?? null,
      created_by: input.created_by ?? null,
    });
    const created = this.findById(info.lastInsertRowid as number);
    if (!created) throw new Error('comment create returned no row');
    return created;
  },

  update(id: number, input: Omit<WeeklyCommentInput, 'created_by'>): WeeklyComment | null {
    getDb().prepare(`
      UPDATE weekly_comments
      SET product_id=@product_id,
          week_start=@week_start,
          week_end=@week_end,
          metric_key=@metric_key,
          dimension_type=@dimension_type,
          dimension_value=@dimension_value,
          problem_type=@problem_type,
          comment_text=@comment_text,
          data_value=@data_value,
          updated_at=datetime('now')
      WHERE id=@id
    `).run({
      id,
      ...input,
      data_value: input.data_value ?? null,
    });
    return this.findById(id);
  },

  delete(id: number): boolean {
    const info = getDb().prepare('DELETE FROM weekly_comments WHERE id = ?').run(id);
    return info.changes > 0;
  },
};
