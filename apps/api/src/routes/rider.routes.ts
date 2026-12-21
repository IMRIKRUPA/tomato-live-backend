import { Router } from 'express';
import {
  acceptRiderOfferController,
  getRiderOffersController,
  updateRiderLocationController,
} from '../controllers/rider.controller';
import {
  authenticate,
  authorize,
  requireRiderSelfOrAdmin,
} from '../middleware/auth';
import { validateRequest } from '../middleware/validate';
import {
  riderIdParamSchema,
  riderOfferParamsSchema,
  updateRiderLocationSchema,
} from '../schemas/rider.schemas';

export const riderRouter = Router();

riderRouter.use(authenticate);

riderRouter.post(
  '/:id/location',
  authorize('RIDER', 'ADMIN'),
  validateRequest({ params: riderIdParamSchema, body: updateRiderLocationSchema }),
  requireRiderSelfOrAdmin('id'),
  updateRiderLocationController,
);

riderRouter.get(
  '/:id/offers',
  authorize('RIDER', 'ADMIN'),
  validateRequest({ params: riderIdParamSchema }),
  requireRiderSelfOrAdmin('id'),
  getRiderOffersController,
);

riderRouter.post(
  '/:id/offers/:offerId/accept',
  authorize('RIDER', 'ADMIN'),
  validateRequest({ params: riderOfferParamsSchema }),
  requireRiderSelfOrAdmin('id'),
  acceptRiderOfferController,
);
