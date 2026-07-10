import { getDb } from '@config/database';

export type ProductEventType = 'promotion' | 'advertising' | 'release' | 'holiday' | 'other';

export interface ProductEvent {
  id: number;
  product_id: string;
  title: string;
  event_type: ProductEventType;
  start_date: string;
  end_date: string;
  note: string | null;
  color: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProductEventInput {
  product_id: string;
  title: string;
  event_type: ProductEventType;
  start_date: string;
  end_date: string;
  note?: string | null;
  color?: string | null;
  created_by?: number | null;
}

export const EVENT_TYPES: ProductEventType[] = ['promotion', 'advertising', 'release', 'holiday', 'other'];

export const ProductEventModel = {
  listByProduct(productId: string): ProductEvent[] {
    return getDb().prepare(`
      SELECT * FROM product_events
      WHERE product_id = ?
      ORDER BY start_date DESC, id DESC
    `).all(productId) as ProductEvent[];
  },

  findById(id: number): ProductEvent | null {
    return getDb().prepare('SELECT * FROM product_events WHERE id = ?').get(id) as ProductEvent | undefined ?? null;
  },

  create(input: ProductEventInput): ProductEvent {
    const info = getDb().prepare(`
      INSERT INTO product_events
        (product_id, title, event_type, start_date, end_date, note, color, created_by)
      VALUES
        (@product_id, @title, @event_type, @start_date, @end_date, @note, @color, @created_by)
    `).run({
      ...input,
      note: input.note ?? null,
      color: input.color ?? null,
      created_by: input.created_by ?? null,
    });
    const created = this.findById(info.lastInsertRowid as number);
    if (!created) throw new Error('event create returned no row');
    return created;
  },

  update(id: number, input: Omit<ProductEventInput, 'created_by'>): ProductEvent | null {
    getDb().prepare(`
      UPDATE product_events
      SET product_id=@product_id,
          title=@title,
          event_type=@event_type,
          start_date=@start_date,
          end_date=@end_date,
          note=@note,
          color=@color,
          updated_at=datetime('now')
      WHERE id=@id
    `).run({
      id,
      ...input,
      note: input.note ?? null,
      color: input.color ?? null,
    });
    return this.findById(id);
  },

  delete(id: number): boolean {
    const info = getDb().prepare('DELETE FROM product_events WHERE id = ?').run(id);
    return info.changes > 0;
  },

  deleteByProduct(productId: string): number {
    const info = getDb().prepare('DELETE FROM product_events WHERE product_id = ?').run(productId);
    return info.changes;
  },
};
