import { NextFunction, Request, Response } from 'express';
import { AppError } from '@tomato-live/shared';
import { CreateOrderInput, UpdateOrderStatusInput } from '../schemas/order.schemas';
import { createOrder, getOrderById, updateOrderStatus } from '../services/order.service';

function parseIdempotencyKey(req: Request): string | undefined {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key header must be a single string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Idempotency-Key header must be between 1 and 128 characters',
    );
  }
  return trimmed;
}

export async function createOrderController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
    }
    const idempotencyKey = parseIdempotencyKey(req);
    const { order, replayed } = await createOrder(
      req.user,
      req.body as CreateOrderInput,
      idempotencyKey,
    );

    if (replayed) {
      res.setHeader('Idempotent-Replay', 'true');
    }
    res.status(replayed ? 200 : 201).json(order);
  } catch (err) {
    next(err);
  }
}

export async function getOrderController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
    }
    const order = await getOrderById(req.user, req.params.id);
    res.status(200).json(order);
  } catch (err) {
    next(err);
  }
}

export async function updateOrderStatusController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
    }
    const { status } = req.body as UpdateOrderStatusInput;
    const order = await updateOrderStatus(req.user, req.params.id, status);
    res.status(200).json(order);
  } catch (err) {
    next(err);
  }
}
