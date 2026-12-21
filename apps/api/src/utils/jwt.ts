import jwt, { SignOptions } from 'jsonwebtoken';
import { AppError, USER_ROLES, UserRole } from '@tomato-live/shared';
import { env } from '../config/env';

export interface AuthTokenPayload {
  sub: string;
  role: UserRole;
  customerId?: string;
  restaurantId?: string;
  riderId?: string;
}

function getJwtSecret(): string {
  if (!env.JWT_SECRET || env.JWT_SECRET.trim().length < 16) {
    throw new AppError(
      500,
      'INTERNAL_ERROR',
      'JWT_SECRET is not configured properly on the server',
      undefined,
      false,
    );
  }
  return env.JWT_SECRET;
}

export function signAccessToken(payload: AuthTokenPayload): string {
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
    algorithm: 'HS256',
  };
  return jwt.sign(payload, getJwtSecret(), options);
}

export function verifyAccessToken(token: string): AuthTokenPayload {
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
  }

  if (typeof decoded !== 'object' || decoded === null) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid authentication token payload');
  }

  const record = decoded as Record<string, unknown>;
  if (
    typeof record.sub !== 'string' ||
    typeof record.role !== 'string' ||
    !USER_ROLES.includes(record.role as UserRole)
  ) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid authentication token claims');
  }

  const payload: AuthTokenPayload = {
    sub: record.sub,
    role: record.role as UserRole,
  };

  if (typeof record.customerId === 'string') payload.customerId = record.customerId;
  if (typeof record.restaurantId === 'string') payload.restaurantId = record.restaurantId;
  if (typeof record.riderId === 'string') payload.riderId = record.riderId;

  return payload;
}
