import { getDb } from '@config/database';
import type { Product, ProductType } from '../types/panels';

export interface CreateProductInput {
  id: string; // Meta App ID
  name: string;
  platform?: string;
  product_type?: ProductType;
  status?: string;
  build_version?: string;
  category?: string;
  organization?: string;
}

export const ProductModel = {
  findAll(): Product[] {
    return getDb()
      .prepare('SELECT * FROM products ORDER BY name')
      .all() as Product[];
  },

  findById(id: string): Product | undefined {
    return getDb()
      .prepare('SELECT * FROM products WHERE id = ?')
      .get(id) as Product | undefined;
  },

  upsert(input: CreateProductInput): Product {
    const db = getDb();
    const existing = ProductModel.findById(input.id);
    if (existing) {
      db.prepare(`
        UPDATE products SET name=@name, platform=@platform, product_type=@product_type,
          status=@status, build_version=@build_version, category=@category,
          organization=@organization, updated_at=datetime('now')
        WHERE id=@id
      `).run({
        ...input,
        platform: input.platform ?? 'quest',
        product_type: input.product_type ?? existing.product_type ?? 'free_iap',
        status: input.status ?? null,
        build_version: input.build_version ?? null,
        category: input.category ?? null,
        organization: input.organization ?? null,
      });
      return ProductModel.findById(input.id)!;
    }
    db.prepare(`
      INSERT INTO products (id, name, platform, product_type, status, build_version, category, organization)
      VALUES (@id, @name, @platform, @product_type, @status, @build_version, @category, @organization)
    `).run({
      ...input,
      platform: input.platform ?? 'quest',
      product_type: input.product_type ?? 'free_iap',
      status: input.status ?? null,
      build_version: input.build_version ?? null,
      category: input.category ?? null,
      organization: input.organization ?? null,
    });
    return ProductModel.findById(input.id)!;
  },
};
