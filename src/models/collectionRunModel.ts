import { randomUUID } from 'crypto';
import { getDb } from '@config/database';
import type { CollectionRun, RunStatus } from '../types/panels';

export interface CreateRunInput {
  product_id: string;
  panels?: string[];
}

export const CollectionRunModel = {
  create(input: CreateRunInput): CollectionRun {
    const db = getDb();
    const id = randomUUID();
    db.prepare(`
      INSERT INTO collection_runs (id, product_id, status, started_at, panels)
      VALUES (@id, @product_id, 'running', datetime('now'), @panels)
    `).run({
      id,
      product_id: input.product_id,
      panels: input.panels ? JSON.stringify(input.panels) : null,
    });
    return CollectionRunModel.findById(id)!;
  },

  findById(id: string): CollectionRun | undefined {
    return getDb()
      .prepare('SELECT * FROM collection_runs WHERE id = ?')
      .get(id) as CollectionRun | undefined;
  },

  findByProduct(product_id: string, limit = 20): CollectionRun[] {
    return getDb()
      .prepare('SELECT * FROM collection_runs WHERE product_id=? ORDER BY started_at DESC LIMIT ?')
      .all(product_id, limit) as CollectionRun[];
  },

  findLatest(product_id: string): CollectionRun | undefined {
    return getDb()
      .prepare('SELECT * FROM collection_runs WHERE product_id=? ORDER BY started_at DESC LIMIT 1')
      .get(product_id) as CollectionRun | undefined;
  },

  complete(id: string, status: RunStatus = 'success', error?: string): void {
    getDb().prepare(
      `UPDATE collection_runs SET status=@status, completed_at=datetime('now'), error=@error WHERE id=@id`
    ).run({ id, status, error: error ?? null });
  },
};
