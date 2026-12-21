import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { formatErrorResponse } from '@tomato-live/shared';
import { env } from '../config/env';
import { askSupportController } from '../controllers/support.controller';
import { authenticate } from '../middleware/auth';
import { validateRequest } from '../middleware/validate';
import { askSupportSchema } from '../schemas/support.schemas';

const supportLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: env.NODE_ENV === 'test' ? 1000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res
      .status(429)
      .json(formatErrorResponse('RATE_LIMITED', 'Too many support requests, please try again shortly'));
  },
});

export const supportRouter = Router();

supportRouter.use(authenticate);

supportRouter.post(
  '/ask',
  supportLimiter,
  validateRequest({ body: askSupportSchema }),
  askSupportController,
);
