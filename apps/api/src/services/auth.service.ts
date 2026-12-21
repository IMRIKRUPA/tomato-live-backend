import { AppError, Prisma } from '@tomato-live/shared';
import {
  createUserWithRoleProfile,
  findUserByEmailWithProfiles,
  findUserByIdWithProfiles,
  listUsersSafe,
} from '../repositories/user.repository';
import { LoginInput, RegisterInput } from '../schemas/auth.schemas';
import { AuthTokenPayload, signAccessToken } from '../utils/jwt';
import { hashPassword, verifyPassword } from '../utils/password';

type UserWithProfiles = NonNullable<Awaited<ReturnType<typeof findUserByEmailWithProfiles>>>;

export interface SafeUserResponse {
  id: string;
  name: string;
  email: string;
  role: UserWithProfiles['role'];
  createdAt: Date;
  profile:
    | { customerId: string }
    | { restaurantId: string; name: string; latitude: number; longitude: number }
    | { riderId: string; capacity: number; activeLoad: number; reservedLoad: number; isOnline: boolean }
    | null;
}

function toSafeUserResponse(user: UserWithProfiles): SafeUserResponse {
  let profile: SafeUserResponse['profile'] = null;

  if (user.role === 'CUSTOMER' && user.customer) {
    profile = { customerId: user.customer.id };
  } else if (user.role === 'RESTAURANT' && user.restaurant) {
    profile = {
      restaurantId: user.restaurant.id,
      name: user.restaurant.name,
      latitude: user.restaurant.latitude,
      longitude: user.restaurant.longitude,
    };
  } else if (user.role === 'RIDER' && user.rider) {
    profile = {
      riderId: user.rider.id,
      capacity: user.rider.capacity,
      activeLoad: user.rider.activeLoad,
      reservedLoad: user.rider.reservedLoad,
      isOnline: user.rider.isOnline,
    };
  }

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt,
    profile,
  };
}

function buildTokenPayload(user: UserWithProfiles): AuthTokenPayload {
  const payload: AuthTokenPayload = {
    sub: user.id,
    role: user.role,
  };

  if (user.customer) payload.customerId = user.customer.id;
  if (user.restaurant) payload.restaurantId = user.restaurant.id;
  if (user.rider) payload.riderId = user.rider.id;

  return payload;
}

export async function registerUser(input: RegisterInput) {
  const existing = await findUserByEmailWithProfiles(input.email);
  if (existing) {
    throw new AppError(409, 'CONFLICT', 'An account with this email already exists');
  }

  const passwordHash = await hashPassword(input.password);

  try {
    const user = await createUserWithRoleProfile(input, passwordHash);
    const token = signAccessToken(buildTokenPayload(user));
    return {
      token,
      user: toSafeUserResponse(user),
    };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AppError(409, 'CONFLICT', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function loginUser(input: LoginInput) {
  const user = await findUserByEmailWithProfiles(input.email);
  if (!user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password');
  }

  const passwordValid = await verifyPassword(input.password, user.passwordHash);
  if (!passwordValid) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password');
  }

  const token = signAccessToken(buildTokenPayload(user));
  return {
    token,
    user: toSafeUserResponse(user),
  };
}

export async function getAuthenticatedProfile(userId: string) {
  const user = await findUserByIdWithProfiles(userId);
  if (!user) {
    throw new AppError(404, 'NOT_FOUND', 'User account not found');
  }
  return toSafeUserResponse(user);
}

export async function listAllUsersForAdmin(limit: number, offset: number) {
  return listUsersSafe(limit, offset);
}
