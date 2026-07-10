import { Router } from 'express';
import authRouter from './auth';
import productsRouter from './products';
import panelsRouter from './panels';
import scrapeRouter from './scrape';
import usersRouter from './users';
import shadowRouter from './shadow';
import eventsRouter from './events';
import commentsRouter from './comments';
import youtubeRouter from './youtube';
import tiktokRouter from './tiktok';
import adminDatabaseRouter from './adminDatabase';

const router = Router();

router.use('/auth', authRouter);
router.use('/products', productsRouter);
router.use('/panels', panelsRouter);
router.use('/scrape', scrapeRouter);
router.use('/users', usersRouter);
router.use('/shadow', shadowRouter);
router.use('/comments', commentsRouter);
router.use('/youtube', youtubeRouter);
router.use('/tiktok', tiktokRouter);
router.use('/admin-database', adminDatabaseRouter);
router.use('/', eventsRouter);

export default router;
