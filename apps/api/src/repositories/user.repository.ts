import { prisma } from '../db/prisma';
import { RegisterInput } from '../schemas/auth.schemas';

export const userWithProfilesInclude = {
  customer: true,
  restaurant: true,
  rider: true,
} as const;

export async function findUserByEmailWithProfiles(email: string) {
  return prisma.user.findUnique({
    where: { email },
    include: userWithProfilesInclude,
  });
}

export async function findUserByIdWithProfiles(id: string) {
  return prisma.user.findUnique({
    where: { id },
    include: userWithProfilesInclude,
  });
}

export async function createUserWithRoleProfile(input: RegisterInput, passwordHash: string) {
  return prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        name: input.name,
        email: input.email,
        passwordHash,
        role: input.role,
      },
    });

    let customer = null;
    let restaurant = null;
    let rider = null;

    if (input.role === 'CUSTOMER') {
      customer = await tx.customer.create({
        data: { userId: user.id },
      });
    } else if (input.role === 'RESTAURANT') {
      restaurant = await tx.restaurant.create({
        data: {
          userId: user.id,
          name: input.restaurantName,
          latitude: input.latitude,
          longitude: input.longitude,
        },
      });
    } else if (input.role === 'RIDER') {
      rider = await tx.rider.create({
        data: {
          userId: user.id,
          capacity: input.capacity,
          activeLoad: 0,
          reservedLoad: 0,
          isOnline: false,
        },
      });
    }

    return {
      ...user,
      customer,
      restaurant,
      rider,
    };
  });
}

export async function listUsersSafe(limit: number, offset: number) {
  const [users, total] = await Promise.all([
    prisma.user.findMany({
      take: limit,
      skip: offset,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
        customer: { select: { id: true } },
        restaurant: { select: { id: true, name: true } },
        rider: { select: { id: true, capacity: true, isOnline: true } },
      },
    }),
    prisma.user.count(),
  ]);

  return { users, total };
}
