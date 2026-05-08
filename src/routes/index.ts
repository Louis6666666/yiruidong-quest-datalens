import { Router } from 'express';
import authRouter from './auth';
import productsRouter from './products';
import panelsRouter from './panels';
import scrapeRouter from './scrape';
import usersRouter from './users';

const router = Router();

router.use('/auth', authRouter);
router.use('/products', productsRouter);
router.use('/panels', panelsRouter);
router.use('/scrape', scrapeRouter);
router.use('/users', usersRouter);

export default router;
