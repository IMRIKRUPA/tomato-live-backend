import { NextFunction, Request, Response } from 'express';
import { AppError } from '@tomato-live/shared';
import { EvalActorsInput } from '../schemas/eval.schemas';
import { createEvalActors } from '../services/eval.service';

export function requireEvalEnabled(isEnabled: () => boolean) {
  return (_req: Request, _res: Response, next: NextFunction): void => {
    if (!isEnabled()) {
      next(new AppError(404, 'NOT_FOUND', 'Evaluation endpoints are disabled'));
      return;
    }
    next();
  };
}

export async function createEvalActorsController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await createEvalActors(req.body as EvalActorsInput);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
}
