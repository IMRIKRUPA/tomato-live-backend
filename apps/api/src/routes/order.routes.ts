import { Router } from 'express';
import {
  createOrderController,
  getOrderController,
  updateOrderStatusController,
} from '../controllers/order.controller';
import { trackOrderController } from '../controllers/tracking.controller';
import { authenticate, authorize } from '../middleware/auth';
import { validateRequest } from '../middleware/validate';
import {
  createOrderSchema,
  updateOrderStatusSchema,
  uuidParamSchema,
} from '../schemas/order.schemas';

export const orderRouter = Router();

orderRouter.use(authenticate);

orderRouter.post(
  '/',
  authorize('CUSTOMER'),
  validateRequest({ body: createOrderSchema }),
  createOrderController,
);

orderRouter.get(
  '/:id/track',
  validateRequest({ params: uuidParamSchema }),
  trackOrderController,
);

orderRouter.get(
  '/:id',
  validateRequest({ params: uuidParamSchema }),
  getOrderController,
);

orderRouter.post(
  '/:id/status',
  validateRequest({ params: uuidParamSchema, body: updateOrderStatusSchema }),
  updateOrderStatusController,
);
