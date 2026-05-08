import { Router, Request, Response } from 'express';
import { AuthService } from '@services/authService';
import { logger } from '@config/logger';
import { requireAuth, requireRole } from '../middleware/auth';

const router = Router();

/**
 * POST /api/auth/login
 * Manually trigger Meta dashboard login via Playwright.
 *
 * NOTE: this is META-side cookie management (used by the scraper), not
 * dashboard user authentication — see /api/users/login for that. We still
 * gate it on operator+ because triggering a login spins up Playwright and
 * touches the Meta account state, which a viewer should not be able to do.
 */
router.post('/login', requireAuth, requireRole('operator'), async (_req: Request, res: Response) => {
  logger.info('POST /api/auth/login triggered');
  try {
    const result = await AuthService.triggerLogin();
    res.status(result.success ? 200 : 422).json({ ok: result.success, data: result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Login route error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

/**
 * GET /api/auth/status
 * Check current login session status
 */
router.get('/status', requireAuth, async (_req: Request, res: Response) => {
  try {
    const status = await AuthService.getStatus();
    res.json({ ok: true, data: status });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Status route error', { message });
    res.status(500).json({ ok: false, error: message });
  }
});

export default router;
