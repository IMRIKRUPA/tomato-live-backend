import { OfferStatus, OrderStatus, Prisma } from '@tomato-live/shared';
import { prisma } from '../db/prisma';

const DISPATCHABLE_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'READY',
  'AWAITING_DISPATCH',
]);

export interface DispatchableOrderSnapshot {
  id: string;
  restaurantId: string;
  status: OrderStatus;
  pickupLatitude: number;
  pickupLongitude: number;
  assignedRiderId: string | null;
  hasAssignment: boolean;
}

export interface PendingOfferSnapshot {
  id: string;
  orderId: string;
  riderId: string;
  expiresAt: Date;
}

export interface CandidateRiderRow {
  id: string;
  capacity: number;
  activeLoad: number;
  reservedLoad: number;
  isOnline: boolean;
  lastLocationAt: Date | null;
}

export type ReserveOfferAttemptResult =
  | { kind: 'created'; offerId: string; riderId: string; expiresAt: Date }
  | { kind: 'order_unavailable' }
  | { kind: 'already_offered'; offerId: string }
  | { kind: 'rider_ineligible' };

export type ExpireOfferResult =
  | { kind: 'expired'; offerId: string; orderId: string; riderId: string; shouldRedispatch: boolean }
  | { kind: 'skipped' }
  | { kind: 'not_expired' };

export async function getDispatchableOrderSnapshot(
  orderId: string,
): Promise<DispatchableOrderSnapshot | null> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      restaurantId: true,
      status: true,
      pickupLatitude: true,
      pickupLongitude: true,
      assignedRiderId: true,
      assignment: { select: { id: true } },
    },
  });
  if (!order) return null;

  return {
    id: order.id,
    restaurantId: order.restaurantId,
    status: order.status,
    pickupLatitude: order.pickupLatitude,
    pickupLongitude: order.pickupLongitude,
    assignedRiderId: order.assignedRiderId,
    hasAssignment: order.assignment !== null,
  };
}

export async function findPendingOfferForOrder(
  orderId: string,
): Promise<PendingOfferSnapshot | null> {
  return prisma.dispatchOffer.findFirst({
    where: { orderId, status: 'PENDING' },
    select: { id: true, orderId: true, riderId: true, expiresAt: true },
  });
}

export async function findPreviouslyOfferedRiderIds(orderId: string): Promise<Set<string>> {
  const offers = await prisma.dispatchOffer.findMany({
    where: { orderId },
    select: { riderId: true },
  });
  return new Set(offers.map((o) => o.riderId));
}

export async function findCandidateRidersByIds(
  riderIds: string[],
  freshCutoff: Date,
): Promise<CandidateRiderRow[]> {
  if (riderIds.length === 0) return [];
  return prisma.rider.findMany({
    where: {
      id: { in: riderIds },
      isOnline: true,
      lastLocationAt: { gte: freshCutoff },
    },
    select: {
      id: true,
      capacity: true,
      activeLoad: true,
      reservedLoad: true,
      isOnline: true,
      lastLocationAt: true,
    },
  });
}

/**
 * Atomically locks order -> rider, verifies eligibility & capacity,
 * increments reserved_load, and inserts a PENDING DispatchOffer.
 */
export async function reserveRiderAndCreateOfferAtomic(params: {
  orderId: string;
  riderId: string;
  expiresAt: Date;
  freshCutoff: Date;
}): Promise<ReserveOfferAttemptResult> {
  try {
    return await prisma.$transaction(async (tx): Promise<ReserveOfferAttemptResult> => {
      // 1. Lock order row first (global lock order)
      const lockedOrders = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          assigned_rider_id: string | null;
        }>
      >`
        SELECT "id", "status", "assigned_rider_id"
        FROM "orders"
        WHERE "id" = ${params.orderId}
        FOR UPDATE
      `;

      if (lockedOrders.length === 0) {
        return { kind: 'order_unavailable' };
      }
      const order = lockedOrders[0];

      if (!DISPATCHABLE_STATUSES.has(order.status) || order.assigned_rider_id !== null) {
        return { kind: 'order_unavailable' };
      }

      const existingAssignment = await tx.assignment.findUnique({
        where: { orderId: order.id },
        select: { id: true },
      });
      if (existingAssignment) {
        return { kind: 'order_unavailable' };
      }

      const existingPending = await tx.dispatchOffer.findFirst({
        where: { orderId: order.id, status: 'PENDING' },
        select: { id: true },
      });
      if (existingPending) {
        return { kind: 'already_offered', offerId: existingPending.id };
      }

      // 2. Lock candidate rider row second
      const lockedRiders = await tx.$queryRaw<
        Array<{
          id: string;
          capacity: number;
          active_load: number;
          reserved_load: number;
          is_online: boolean;
          last_location_at: Date | null;
        }>
      >`
        SELECT "id", "capacity", "active_load", "reserved_load", "is_online", "last_location_at"
        FROM "riders"
        WHERE "id" = ${params.riderId}
        FOR UPDATE
      `;

      if (lockedRiders.length === 0) {
        return { kind: 'rider_ineligible' };
      }
      const rider = lockedRiders[0];

      const isFresh =
        rider.last_location_at !== null &&
        rider.last_location_at.getTime() >= params.freshCutoff.getTime();
      const hasCapacity = rider.active_load + rider.reserved_load < rider.capacity;

      if (!rider.is_online || !isFresh || !hasCapacity) {
        return { kind: 'rider_ineligible' };
      }

      // Exclude riders already offered for this order
      const priorOffer = await tx.dispatchOffer.findFirst({
        where: { orderId: order.id, riderId: rider.id },
        select: { id: true },
      });
      if (priorOffer) {
        return { kind: 'rider_ineligible' };
      }

      await tx.rider.update({
        where: { id: rider.id },
        data: { reservedLoad: rider.reserved_load + 1 },
      });

      const created = await tx.dispatchOffer.create({
        data: {
          orderId: order.id,
          riderId: rider.id,
          status: 'PENDING',
          expiresAt: params.expiresAt,
        },
        select: { id: true, expiresAt: true },
      });

      if (order.status === 'AWAITING_DISPATCH') {
        await tx.order.update({
          where: { id: order.id },
          data: { status: 'READY' },
        });
      }

      return {
        kind: 'created',
        offerId: created.id,
        riderId: rider.id,
        expiresAt: created.expiresAt,
      };
    });
  } catch (err) {
    // Unique partial index dispatch_offers_one_pending_per_order_idx or conflict
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const pending = await findPendingOfferForOrder(params.orderId);
      if (pending) {
        return { kind: 'already_offered', offerId: pending.id };
      }
      return { kind: 'order_unavailable' };
    }
    throw err;
  }
}

export async function markOrderAwaitingDispatchIfUnassigned(orderId: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const lockedOrders = await tx.$queryRaw<
      Array<{ id: string; status: OrderStatus; assigned_rider_id: string | null }>
    >`
      SELECT "id", "status", "assigned_rider_id"
      FROM "orders"
      WHERE "id" = ${orderId}
      FOR UPDATE
    `;
    if (lockedOrders.length === 0) return false;
    const order = lockedOrders[0];
    if (order.status !== 'READY' || order.assigned_rider_id !== null) return false;

    const pending = await tx.dispatchOffer.findFirst({
      where: { orderId, status: 'PENDING' },
      select: { id: true },
    });
    if (pending) return false;

    await tx.order.update({
      where: { id: orderId },
      data: { status: 'AWAITING_DISPATCH' },
    });
    return true;
  });
}

/**
 * Atomically expires an overdue PENDING offer and releases reserved_load exactly once.
 * Consistent lock order: orders -> riders -> dispatch_offers.
 */
export async function expireOfferAtomic(params: {
  offerId: string;
  orderId: string;
  riderId: string;
  now: Date;
}): Promise<ExpireOfferResult> {
  return prisma.$transaction(async (tx): Promise<ExpireOfferResult> => {
    const lockedOrders = await tx.$queryRaw<
      Array<{
        id: string;
        status: OrderStatus;
        assigned_rider_id: string | null;
      }>
    >`
      SELECT "id", "status", "assigned_rider_id"
      FROM "orders"
      WHERE "id" = ${params.orderId}
      FOR UPDATE
    `;
    if (lockedOrders.length === 0) {
      return { kind: 'skipped' };
    }
    const order = lockedOrders[0];

    await tx.$queryRaw`
      SELECT "id" FROM "riders" WHERE "id" = ${params.riderId} FOR UPDATE
    `;

    const lockedOffers = await tx.$queryRaw<
      Array<{
        id: string;
        order_id: string;
        rider_id: string;
        status: OfferStatus;
        expires_at: Date;
      }>
    >`
      SELECT "id", "order_id", "rider_id", "status", "expires_at"
      FROM "dispatch_offers"
      WHERE "id" = ${params.offerId}
      FOR UPDATE
    `;
    if (lockedOffers.length === 0) {
      return { kind: 'skipped' };
    }
    const offer = lockedOffers[0];

    if (offer.status !== 'PENDING') {
      return { kind: 'skipped' };
    }

    if (offer.expires_at.getTime() > params.now.getTime()) {
      return { kind: 'not_expired' };
    }

    const updated = await tx.dispatchOffer.updateMany({
      where: { id: offer.id, status: 'PENDING' },
      data: { status: 'EXPIRED' },
    });
    if (updated.count !== 1) {
      return { kind: 'skipped' };
    }

    await tx.$executeRaw`
      UPDATE "riders"
      SET "reserved_load" = GREATEST("reserved_load" - 1, 0)
      WHERE "id" = ${offer.rider_id}
    `;

    const existingAssignment = await tx.assignment.findUnique({
      where: { orderId: order.id },
      select: { id: true },
    });

    const shouldRedispatch =
      DISPATCHABLE_STATUSES.has(order.status) &&
      order.assigned_rider_id === null &&
      existingAssignment === null;

    return {
      kind: 'expired',
      offerId: offer.id,
      orderId: offer.order_id,
      riderId: offer.rider_id,
      shouldRedispatch,
    };
  });
}

export async function findOverduePendingOffers(
  now: Date,
  limit = 100,
): Promise<Array<{ id: string; orderId: string; riderId: string }>> {
  return prisma.dispatchOffer.findMany({
    where: {
      status: 'PENDING',
      expiresAt: { lte: now },
    },
    take: limit,
    orderBy: { expiresAt: 'asc' },
    select: {
      id: true,
      orderId: true,
      riderId: true,
    },
  });
}
