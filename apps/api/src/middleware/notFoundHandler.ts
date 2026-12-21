import { Request, Response } from 'express';
import { formatErrorResponse } from '@tomato-live/shared';

export function notFoundHandler(req: Request, res: Response): void {
  res
    .status(404)
    .json(formatErrorResponse('NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
}
