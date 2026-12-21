import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, formatErrorResponse } from '@tomato-live/shared';
import { logger } from '../config/logger';

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json(formatErrorResponse(err.code, err.message, err.details));
    return;
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    res
      .status(400)
      .json(formatErrorResponse('VALIDATION_ERROR', 'Invalid request payload', details));
    return;
  }

  if (
    err instanceof SyntaxError &&
    'status' in err &&
    (err as { status?: number }).status === 400
  ) {
    res
      .status(400)
      .json(formatErrorResponse('VALIDATION_ERROR', 'Malformed JSON in request body'));
    return;
  }

  logger.error(
    {
      err,
      method: req.method,
      path: req.originalUrl,
    },
    'Unhandled API error',
  );

  res
    .status(500)
    .json(formatErrorResponse('INTERNAL_ERROR', 'An unexpected internal error occurred'));
}
