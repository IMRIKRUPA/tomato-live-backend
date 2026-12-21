import { Router } from 'express';
import { listUsersController } from '../controllers/auth.controller';
import { authenticate, authorize } from '../middleware/auth';
import { validateRequest } from '../middleware/validate';
import { paginationQuerySchema } from '../schemas/auth.schemas';

export const adminRouter = Router();

adminRouter.use(authenticate, authorize('ADMIN'));

adminRouter.get(
  '/users',
  validateRequest({ query: paginationQuerySchema }),
  listUsersController,
);
