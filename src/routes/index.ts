import { Router } from 'express';
import authRouter from './auth';
import productsRouter from './products';
import panelsRouter from './panels';
import scrapeRouter from './scrape';

const router = Router();

router.use('/auth', authRouter);
router.use('/products', productsRouter);
router.use('/panels', panelsRouter);
router.use('/scrape', scrapeRouter);

export default router;
