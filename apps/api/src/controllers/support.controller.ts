import { NextFunction, Request, Response } from 'express';
import { AppError } from '@tomato-live/shared';
import { AskSupportInput } from '../schemas/support.schemas';
import { askSupport } from '../services/support.service';

export async function askSupportController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
    }
    const result = await askSupport(req.user, req.body as AskSupportInput);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}
