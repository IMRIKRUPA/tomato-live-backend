import { UserRole } from '@tomato-live/shared';

export interface AuthenticatedUser {
  id: string;
  role: UserRole;
  customerId?: string;
  restaurantId?: string;
  riderId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export {};
