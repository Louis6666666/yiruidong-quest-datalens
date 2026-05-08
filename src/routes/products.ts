import { Router, Request, Response } from 'express';
import { ProductService } from '@services/productService';
import { logger } from '@config/logger';
import { requireAuth, requireRole } from '../middleware/auth';

const router = Router();

/**
 * GET /api/products
 * List all active products
 */
router.get('/', requireAuth, (_req: Request, res: Response) => {
  try {
    const products = ProductService.listProducts();
    res.json({ ok: true, data: products, total: products.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('List products error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/products/:id
 * Get a single product with latest panel data
 */
router.get('/:id', requireAuth, (req: Request, res: Response) => {
  const id = req.params.id;
  if (!id) {
    res.status(400).json({ ok: false, error: 'Invalid product id' });
    return;
  }
  try {
    const product = ProductService.getProductWithPanels(id);
    if (!product) {
      res.status(404).json({ ok: false, error: 'Product not found' });
      return;
    }
    res.json({ ok: true, data: product });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Get product error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * POST /api/products
 * Upsert a product (create or update)
 */
router.post('/', requireAuth, requireRole('admin'), (req: Request, res: Response) => {
  const { id, name, platform, product_type, status, build_version, category, organization } = req.body;
  if (!id || !name) {
    res.status(400).json({ ok: false, error: 'id and name are required' });
    return;
  }
  try {
    const product = ProductService.upsertProduct({ id, name, platform, product_type, status, build_version, category, organization });
    res.status(201).json({ ok: true, data: product });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Upsert product error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

export default router;
