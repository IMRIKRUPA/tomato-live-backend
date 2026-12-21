import crypto from 'node:crypto';
import { AppError, OrderStatus, Prisma } from '@tomato-live/shared';
import { AuthenticatedUser } from '../types/express';
import { getTrackingEventPublisher } from '../events/tracking.publisher';
import { getDispatchPublisher } from '../queues/dispatch.publisher';
import {
  createOrderAtomic,
  findIdempotencyRecordWithOrder,
  findMenuItemsByIds,
  findOrderByIdWithItems,
  findRestaurantById,
  OrderWithItems,
  transitionOrderStatusConditional,
} from '../repositories/order.repository';
import { CreateOrderInput } from '../schemas/order.schemas';
import { validateOrderStatusTransition } from '../utils/order-state-machine';

export interface SerializedOrder {
  id: string;
  status: OrderStatus;
  total: number;
  paymentStatus: OrderWithItems['paymentStatus'];
  customerId: string;
  restaurantId: string;
  assignedRiderId: string | null;
  pickupLatitude: number;
  pickupLongitude: number;
  deliveryLatitude: number;
  deliveryLongitude: number;
  items: Array<{
    id: string;
    name: string;
    quantity: number;
    unitPrice: number;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

export function serializeOrder(order: OrderWithItems): SerializedOrder {
  return {
    id: order.id,
    status: order.status,
    total: Number(order.total),
    paymentStatus: order.paymentStatus,
    customerId: order.customerId,
    restaurantId: order.restaurantId,
    assignedRiderId: order.assignedRiderId,
    pickupLatitude: order.pickupLatitude,
    pickupLongitude: order.pickupLongitude,
    deliveryLatitude: order.deliveryLatitude,
    deliveryLongitude: order.deliveryLongitude,
    items: order.items.map((item) => ({
      id: item.id,
      name: item.name,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
    })),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

function normalizeAndAggregateItems(items: CreateOrderInput['items']) {
  const quantities = new Map<string, number>();
  for (const item of items) {
    quantities.set(item.menuItemId, (quantities.get(item.menuItemId) ?? 0) + item.quantity);
  }
  return Array.from(quantities.entries())
    .map(([menuItemId, quantity]) => ({ menuItemId, quantity }))
    .sort((a, b) => a.menuItemId.localeCompare(b.menuItemId));
}

function computeOrderRequestHash(
  input: CreateOrderInput,
  normalizedItems: Array<{ menuItemId: string; quantity: number }>,
): string {
  const canonicalPayload = {
    restaurantId: input.restaurantId,
    deliveryLatitude: input.deliveryLatitude,
    deliveryLongitude: input.deliveryLongitude,
    items: normalizedItems,
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPayload)).digest('hex');
}

function assertIdempotencyReplay(
  existingRequestHash: string,
  incomingRequestHash: string,
  existingOrder: OrderWithItems,
): { order: SerializedOrder; replayed: true } {
  if (existingRequestHash !== incomingRequestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'Idempotency-Key has already been used with a different request payload',
    );
  }
  return {
    order: serializeOrder(existingOrder),
    replayed: true,
  };
}

export async function createOrder(
  actor: AuthenticatedUser,
  input: CreateOrderInput,
  idempotencyKey?: string,
): Promise<{ order: SerializedOrder; replayed: boolean }> {
  if (actor.role !== 'CUSTOMER' || !actor.customerId) {
    throw new AppError(403, 'FORBIDDEN', 'Only customers can place orders');
  }

  const normalizedItems = normalizeAndAggregateItems(input.items);
  for (const item of normalizedItems) {
    if (item.quantity > 50) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Combined quantity for a single menu item cannot exceed 50',
      );
    }
  }

  const requestHash = computeOrderRequestHash(input, normalizedItems);

  // Fast-path idempotency check before creating a new order
  if (idempotencyKey !== undefined) {
    const existingRecord = await findIdempotencyRecordWithOrder(actor.customerId, idempotencyKey);
    if (existingRecord) {
      return assertIdempotencyReplay(
        existingRecord.requestHash,
        requestHash,
        existingRecord.order,
      );
    }
  }

  const restaurant = await findRestaurantById(input.restaurantId);
  if (!restaurant) {
    throw new AppError(404, 'NOT_FOUND', 'Restaurant not found');
  }

  const menuItemIds = normalizedItems.map((i) => i.menuItemId);
  const dbMenuItems = await findMenuItemsByIds(restaurant.id, menuItemIds);
  const menuById = new Map(dbMenuItems.map((m) => [m.id, m]));

  let computedTotal = new Prisma.Decimal(0);
  const orderItemsData: Array<{
    name: string;
    quantity: number;
    unitPrice: Prisma.Decimal;
  }> = [];

  for (const requested of normalizedItems) {
    const menuItem = menuById.get(requested.menuItemId);
    if (!menuItem) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `Menu item ${requested.menuItemId} does not belong to this restaurant`,
      );
    }
    if (!menuItem.isAvailable) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `Menu item "${menuItem.name}" is currently unavailable`,
      );
    }

    // Trusted server-side calculation using exact decimal arithmetic
    const lineTotal = menuItem.price.mul(requested.quantity);
    computedTotal = computedTotal.add(lineTotal);

    orderItemsData.push({
      name: menuItem.name,
      quantity: requested.quantity,
      unitPrice: menuItem.price,
    });
  }

  try {
    const created = await createOrderAtomic({
      customerId: actor.customerId,
      restaurantId: restaurant.id,
      total: computedTotal,
      pickupLatitude: restaurant.latitude,
      pickupLongitude: restaurant.longitude,
      deliveryLatitude: input.deliveryLatitude,
      deliveryLongitude: input.deliveryLongitude,
      items: orderItemsData,
      idempotency:
        idempotencyKey !== undefined ? { key: idempotencyKey, requestHash } : undefined,
    });

    return {
      order: serializeOrder(created),
      replayed: false,
    };
  } catch (err) {
    // Handle concurrent duplicate request race: losing tx rolls back automatically
    // and we return the winning order if the request hash matches.
    if (
      idempotencyKey !== undefined &&
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      const winner = await findIdempotencyRecordWithOrder(actor.customerId, idempotencyKey);
      if (winner) {
        return assertIdempotencyReplay(winner.requestHash, requestHash, winner.order);
      }
    }
    throw err;
  }
}

export async function getOrderById(
  actor: AuthenticatedUser,
  orderId: string,
): Promise<SerializedOrder> {
  const order = await findOrderByIdWithItems(orderId);
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }

  const canAccess =
    actor.role === 'ADMIN' ||
    (actor.role === 'CUSTOMER' && actor.customerId === order.customerId) ||
    (actor.role === 'RESTAURANT' && actor.restaurantId === order.restaurantId) ||
    (actor.role === 'RIDER' && actor.riderId !== undefined && actor.riderId === order.assignedRiderId);

  if (!canAccess) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  return serializeOrder(order);
}

export async function updateOrderStatus(
  actor: AuthenticatedUser,
  orderId: string,
  targetStatus: OrderStatus,
): Promise<SerializedOrder> {
  const existing = await findOrderByIdWithItems(orderId);
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }

  validateOrderStatusTransition({
    currentStatus: existing.status,
    targetStatus,
    paymentStatus: existing.paymentStatus,
    actorRole: actor.role,
    isOwningCustomer: actor.customerId === existing.customerId,
    isOwningRestaurant: actor.restaurantId === existing.restaurantId,
    isAssignedRider:
      actor.riderId !== undefined &&
      existing.assignedRiderId !== null &&
      actor.riderId === existing.assignedRiderId,
  });

  const updated = await transitionOrderStatusConditional(
    existing.id,
    existing.status,
    targetStatus,
  );
  if (!updated) {
    throw new AppError(
      409,
      'CONFLICT',
      'Order status was updated concurrently; please refresh and retry',
    );
  }

  // Publish status event strictly AFTER the PostgreSQL transaction commits.
  const trackingPublisher = getTrackingEventPublisher();
  if (trackingPublisher.publishOrderStatus) {
    await trackingPublisher.publishOrderStatus({
      orderId: updated.id,
      status: updated.status,
      updatedAt: updated.updatedAt.toISOString(),
    });
  }

  // Enqueue asynchronous dispatch ONLY after READY status is committed.
  if (targetStatus === 'READY') {
    await getDispatchPublisher().enqueueOrderDispatch({
      orderId: updated.id,
      restaurantId: updated.restaurantId,
      pickupLatitude: updated.pickupLatitude,
      pickupLongitude: updated.pickupLongitude,
    });
  }

  return serializeOrder(updated);
}
