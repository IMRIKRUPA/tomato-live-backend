import { OrderStatus, Prisma } from '@tomato-live/shared';
import { prisma } from '../db/prisma';

export const orderWithItemsInclude = {
  items: {
    orderBy: { name: 'asc' as const },
  },
} as const;

export type OrderWithItems = Prisma.OrderGetPayload<{
  include: typeof orderWithItemsInclude;
}>;

export async function findRestaurantById(restaurantId: string) {
  return prisma.restaurant.findUnique({
    where: { id: restaurantId },
    select: {
      id: true,
      name: true,
      latitude: true,
      longitude: true,
    },
  });
}

export async function findMenuItemsByIds(restaurantId: string, menuItemIds: string[]) {
  return prisma.menuItem.findMany({
    where: {
      restaurantId,
      id: { in: menuItemIds },
    },
    select: {
      id: true,
      name: true,
      price: true,
      isAvailable: true,
    },
  });
}

export async function findOrderByIdWithItems(orderId: string): Promise<OrderWithItems | null> {
  return prisma.order.findUnique({
    where: { id: orderId },
    include: orderWithItemsInclude,
  });
}

export async function findIdempotencyRecordWithOrder(customerId: string, key: string) {
  return prisma.idempotencyRecord.findUnique({
    where: {
      customerId_key: {
        customerId,
        key,
      },
    },
    include: {
      order: {
        include: orderWithItemsInclude,
      },
    },
  });
}

export interface CreateOrderData {
  customerId: string;
  restaurantId: string;
  total: Prisma.Decimal;
  pickupLatitude: number;
  pickupLongitude: number;
  deliveryLatitude: number;
  deliveryLongitude: number;
  items: Array<{
    name: string;
    quantity: number;
    unitPrice: Prisma.Decimal;
  }>;
  idempotency?: {
    key: string;
    requestHash: string;
  };
}

export async function createOrderAtomic(data: CreateOrderData): Promise<OrderWithItems> {
  return prisma.$transaction(async (tx) => {
    const order = await tx.order.create({
      data: {
        customerId: data.customerId,
        restaurantId: data.restaurantId,
        status: 'PLACED',
        paymentStatus: 'PENDING',
        total: data.total,
        pickupLatitude: data.pickupLatitude,
        pickupLongitude: data.pickupLongitude,
        deliveryLatitude: data.deliveryLatitude,
        deliveryLongitude: data.deliveryLongitude,
        items: {
          create: data.items,
        },
      },
      include: orderWithItemsInclude,
    });

    if (data.idempotency) {
      await tx.idempotencyRecord.create({
        data: {
          customerId: data.customerId,
          key: data.idempotency.key,
          requestHash: data.idempotency.requestHash,
          orderId: order.id,
        },
      });
    }

    return order;
  });
}

/**
 * Conditionally transitions an order only if its current status matches expectedStatus.
 * Prevents concurrent conflicting status updates.
 */
export async function transitionOrderStatusConditional(
  orderId: string,
  expectedStatus: OrderStatus,
  targetStatus: OrderStatus,
): Promise<OrderWithItems | null> {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.order.updateMany({
      where: {
        id: orderId,
        status: expectedStatus,
      },
      data: {
        status: targetStatus,
      },
    });

    if (updated.count === 0) {
      return null;
    }

    // Release pending dispatch offer reservations if order is cancelled before assignment.
    if (targetStatus === 'CANCELLED') {
      const pendingOffers = await tx.dispatchOffer.findMany({
        where: { orderId, status: 'PENDING' },
        select: { id: true, riderId: true },
      });
      for (const offer of pendingOffers) {
        const expired = await tx.dispatchOffer.updateMany({
          where: { id: offer.id, status: 'PENDING' },
          data: { status: 'REJECTED' },
        });
        if (expired.count === 1) {
          await tx.$executeRaw`
            UPDATE "riders"
            SET "reserved_load" = GREATEST("reserved_load" - 1, 0)
            WHERE "id" = ${offer.riderId}
          `;
        }
      }
    }

    // Release active load once an assigned order is delivered.
    if (targetStatus === 'DELIVERED') {
      const assignment = await tx.assignment.findUnique({
        where: { orderId },
        select: { id: true, riderId: true, deliveredAt: true },
      });
      if (assignment && assignment.deliveredAt === null) {
        await tx.assignment.update({
          where: { id: assignment.id },
          data: { deliveredAt: new Date() },
        });
        await tx.$executeRaw`
          UPDATE "riders"
          SET "active_load" = GREATEST("active_load" - 1, 0)
          WHERE "id" = ${assignment.riderId}
        `;
      }
    }

    return tx.order.findUnique({
      where: { id: orderId },
      include: orderWithItemsInclude,
    });
  });
}
