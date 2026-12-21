import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { formatErrorResponse } from '@tomato-live/shared';
import { env } from '../config/env';
import {
  loginController,
  meController,
  registerController,
} from '../controllers/auth.controller';
import { authenticate } from '../middleware/auth';
import { validateRequest } from '../middleware/validate';
import { loginSchema, registerSchema } from '../schemas/auth.schemas';

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.NODE_ENV === 'test' ? 1000 : 100,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res
      .status(429)
      .json(formatErrorResponse('RATE_LIMITED', 'Too many authentication attempts, please try again later'));
  },
});

export const authRouter = Router();

authRouter.post(
  '/register',
  authLimiter,
  validateRequest({ body: registerSchema }),
  registerController,
);

authRouter.post(
  '/login',
  authLimiter,
  validateRequest({ body: loginSchema }),
  loginController,
);

authRouter.get('/me', authenticate, meController);
