import { NextFunction, Request, Response } from 'express';
import { AppError, UserRole } from '@tomato-live/shared';
import { verifyAccessToken } from '../utils/jwt';

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const [scheme, token, ...rest] = headerValue.trim().split(/\s+/);
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token || rest.length > 0) {
    return null;
  }
  return token;
}

/**
 * Verifies the Bearer JWT token and attaches trusted identity to req.user.
 */
export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing or malformed Authorization header'));
    return;
  }

  try {
    const payload = verifyAccessToken(token);
    req.user = {
      id: payload.sub,
      role: payload.role,
      customerId: payload.customerId,
      restaurantId: payload.restaurantId,
      riderId: payload.riderId,
    };
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Restricts route access to the specified user roles.
 */
export function authorize(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication is required'));
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      next(
        new AppError(
          403,
          'FORBIDDEN',
          `Role ${req.user.role} is not permitted to access this resource`,
        ),
      );
      return;
    }

    next();
  };
}

/**
 * Reusable ownership check for service/controller layers.
 */
export function assertOwnership(
  actorOwnerId: string | undefined,
  resourceOwnerId: string,
  resourceLabel: string,
): void {
  if (!actorOwnerId || actorOwnerId !== resourceOwnerId) {
    throw new AppError(403, 'FORBIDDEN', `You do not have access to this ${resourceLabel}`);
  }
}

export function requireCustomerSelfOrAdmin(paramName = 'id') {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication is required'));
      return;
    }
    if (req.user.role === 'ADMIN') {
      next();
      return;
    }
    const targetId = req.params[paramName];
    if (req.user.role !== 'CUSTOMER' || !req.user.customerId || req.user.customerId !== targetId) {
      next(new AppError(403, 'FORBIDDEN', 'You can only access your own customer resource'));
      return;
    }
    next();
  };
}

export function requireRestaurantSelfOrAdmin(paramName = 'id') {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication is required'));
      return;
    }
    if (req.user.role === 'ADMIN') {
      next();
      return;
    }
    const targetId = req.params[paramName];
    if (
      req.user.role !== 'RESTAURANT' ||
      !req.user.restaurantId ||
      req.user.restaurantId !== targetId
    ) {
      next(new AppError(403, 'FORBIDDEN', 'You can only access your own restaurant resource'));
      return;
    }
    next();
  };
}

export function requireRiderSelfOrAdmin(paramName = 'id') {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication is required'));
      return;
    }
    if (req.user.role === 'ADMIN') {
      next();
      return;
    }
    const targetId = req.params[paramName];
    if (req.user.role !== 'RIDER' || !req.user.riderId || req.user.riderId !== targetId) {
      next(new AppError(403, 'FORBIDDEN', 'You can only access your own rider resource'));
      return;
    }
    next();
  };
}
