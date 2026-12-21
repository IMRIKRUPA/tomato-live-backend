import { Router } from 'express';
import { env } from '../config/env';
import {
  createEvalActorsController,
  requireEvalEnabled,
} from '../controllers/eval.controller';
import { validateRequest } from '../middleware/validate';
import { evalActorsSchema } from '../schemas/eval.schemas';

export function createEvalRouter(isEnabled: () => boolean = () => env.ENABLE_EVAL_ENDPOINTS) {
  const router = Router();

  router.post(
    '/actors',
    requireEvalEnabled(isEnabled),
    validateRequest({ body: evalActorsSchema }),
    createEvalActorsController,
  );

  return router;
}

export const evalRouter = createEvalRouter();
