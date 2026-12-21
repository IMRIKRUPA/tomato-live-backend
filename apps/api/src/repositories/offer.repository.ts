import { AppError, OfferStatus, OrderStatus, Prisma } from '@tomato-live/shared';
import { prisma } from '../db/prisma';

const ELIGIBLE_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'READY',
  'AWAITING_DISPATCH',
]);

export interface ActiveOfferSummary {
  offer_id: string;
  order_id: string;
}

export interface AcceptOfferResult {
  offer_id: string;
  order_id: string;
  rider_id: string;
  assignment_id: string;
  status: OfferStatus;
  assigned_at: string;
  idempotent_replay: boolean;
}

type TransactionAcceptOutcome =
  | { kind: 'accepted'; result: AcceptOfferResult }
  | { kind: 'expired' }
  | { kind: 'invalid_order_status'; status: OrderStatus }
  | { kind: 'order_already_assigned' }
  | { kind: 'capacity_exceeded' };

export async function listActiveOffersForRider(
  riderId: string,
  now: Date = new Date(),
): Promise<ActiveOfferSummary[]> {
  const offers = await prisma.dispatchOffer.findMany({
    where: {
      riderId,
      status: 'PENDING',
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      orderId: true,
    },
  });

  return offers.map((offer) => ({
    offer_id: offer.id,
    order_id: offer.orderId,
  }));
}

async function releasePendingReservationInTx(
  tx: Prisma.TransactionClient,
  offerId: string,
  riderId: string,
  newStatus: 'EXPIRED' | 'REJECTED',
): Promise<boolean> {
  const updated = await tx.dispatchOffer.updateMany({
    where: {
      id: offerId,
      status: 'PENDING',
    },
    data: {
      status: newStatus,
    },
  });

  if (updated.count === 1) {
    await tx.$executeRaw`
      UPDATE "riders"
      SET "reserved_load" = GREATEST("reserved_load" - 1, 0)
      WHERE "id" = ${riderId}
    `;
    return true;
  }
  return false;
}

/**
 * Atomically accepts a dispatch offer using PostgreSQL as the source of truth.
 * Consistent lock order prevents deadlocks: orders -> riders -> dispatch_offers.
 */
export async function acceptDispatchOffer(
  riderId: string,
  offerId: string,
  now: Date = new Date(),
): Promise<AcceptOfferResult> {
  // Unlocked lookup to determine orderId and verify offer ownership before locking.
  const initialOffer = await prisma.dispatchOffer.findUnique({
    where: { id: offerId },
    select: {
      id: true,
      orderId: true,
      riderId: true,
    },
  });

  if (!initialOffer) {
    throw new AppError(404, 'NOT_FOUND', 'Dispatch offer not found');
  }

  if (initialOffer.riderId !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'You cannot accept another rider\'s offer');
  }

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const outcome = await prisma.$transaction(
        async (tx): Promise<TransactionAcceptOutcome> => {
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
            WHERE "id" = ${initialOffer.orderId}
            FOR UPDATE
          `;

          if (lockedOrders.length === 0) {
            throw new AppError(404, 'NOT_FOUND', 'Order not found');
          }
          const order = lockedOrders[0];

          // 2. Lock rider row second
          const lockedRiders = await tx.$queryRaw<
            Array<{
              id: string;
              capacity: number;
              active_load: number;
              reserved_load: number;
            }>
          >`
            SELECT "id", "capacity", "active_load", "reserved_load"
            FROM "riders"
            WHERE "id" = ${riderId}
            FOR UPDATE
          `;

          if (lockedRiders.length === 0) {
            throw new AppError(404, 'NOT_FOUND', 'Rider not found');
          }
          const rider = lockedRiders[0];

          // 3. Lock offer row third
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
            WHERE "id" = ${offerId}
            FOR UPDATE
          `;

          if (lockedOffers.length === 0) {
            throw new AppError(404, 'NOT_FOUND', 'Dispatch offer not found');
          }
          const offer = lockedOffers[0];

          if (offer.rider_id !== riderId) {
            throw new AppError(403, 'FORBIDDEN', 'You cannot accept another rider\'s offer');
          }

          // Idempotent duplicate accept: same rider already accepted this offer
          if (offer.status === 'ACCEPTED' && order.assigned_rider_id === riderId) {
            const existingAssignment = await tx.assignment.findUnique({
              where: { orderId: order.id },
            });
            if (existingAssignment) {
              return {
                kind: 'accepted',
                result: {
                  offer_id: offer.id,
                  order_id: order.id,
                  rider_id: riderId,
                  assignment_id: existingAssignment.id,
                  status: 'ACCEPTED',
                  assigned_at: existingAssignment.assignedAt.toISOString(),
                  idempotent_replay: true,
                },
              };
            }
          }

          if (offer.status === 'EXPIRED') {
            return { kind: 'expired' };
          }

          if (offer.status === 'REJECTED') {
            throw new AppError(409, 'CONFLICT', 'Dispatch offer has already been rejected');
          }

          if (offer.status !== 'PENDING') {
            throw new AppError(409, 'CONFLICT', 'Dispatch offer is no longer pending');
          }

          // Expired pending offer: persist expiry and release reservation before returning error
          if (offer.expires_at.getTime() <= now.getTime()) {
            await releasePendingReservationInTx(tx, offer.id, riderId, 'EXPIRED');
            return { kind: 'expired' };
          }

          // Order must still be eligible for dispatch assignment
          if (!ELIGIBLE_ORDER_STATUSES.has(order.status)) {
            await releasePendingReservationInTx(tx, offer.id, riderId, 'REJECTED');
            return { kind: 'invalid_order_status', status: order.status };
          }

          // Check whether order already has an assignment or assigned rider
          const existingAssignment = await tx.assignment.findUnique({
            where: { orderId: order.id },
            select: { id: true },
          });
          if (order.assigned_rider_id !== null || existingAssignment !== null) {
            await releasePendingReservationInTx(tx, offer.id, riderId, 'REJECTED');
            return { kind: 'order_already_assigned' };
          }

          // Never exceed rider capacity even if offers were created outside normal flow
          if (rider.active_load >= rider.capacity) {
            await releasePendingReservationInTx(tx, offer.id, riderId, 'REJECTED');
            return { kind: 'capacity_exceeded' };
          }

          // Convert reservation into active load safely
          const reservedDelta = rider.reserved_load > 0 ? -1 : 0;
          if (rider.active_load + 1 + (rider.reserved_load + reservedDelta) > rider.capacity) {
            await releasePendingReservationInTx(tx, offer.id, riderId, 'REJECTED');
            return { kind: 'capacity_exceeded' };
          }

          const offerUpdate = await tx.dispatchOffer.updateMany({
            where: { id: offer.id, status: 'PENDING' },
            data: { status: 'ACCEPTED' },
          });
          if (offerUpdate.count !== 1) {
            throw new AppError(409, 'CONFLICT', 'Dispatch offer was updated concurrently');
          }

          const assignment = await tx.assignment.create({
            data: {
              orderId: order.id,
              riderId,
              assignedAt: now,
            },
          });

          await tx.order.update({
            where: { id: order.id },
            data: {
              assignedRiderId: riderId,
              ...(order.status === 'AWAITING_DISPATCH' ? { status: 'READY' } : {}),
            },
          });

          await tx.rider.update({
            where: { id: riderId },
            data: {
              activeLoad: rider.active_load + 1,
              reservedLoad: rider.reserved_load + reservedDelta,
            },
          });

          return {
            kind: 'accepted',
            result: {
              offer_id: offer.id,
              order_id: order.id,
              rider_id: riderId,
              assignment_id: assignment.id,
              status: 'ACCEPTED',
              assigned_at: assignment.assignedAt.toISOString(),
              idempotent_replay: false,
            },
          };
        },
      );

      if (outcome.kind === 'accepted') {
        return outcome.result;
      }
      if (outcome.kind === 'expired') {
        throw new AppError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired');
      }
      if (outcome.kind === 'invalid_order_status') {
        throw new AppError(
          409,
          'INVALID_STATE_TRANSITION',
          `Order is not eligible for assignment in status ${outcome.status}`,
        );
      }
      if (outcome.kind === 'order_already_assigned') {
        throw new AppError(409, 'CONFLICT', 'Order has already been assigned to another rider');
      }
      throw new AppError(409, 'CAPACITY_EXCEEDED', 'Rider has no remaining capacity');
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        if (err.code === 'P2002') {
          throw new AppError(409, 'CONFLICT', 'Order has already been assigned to another rider');
        }
        if (err.code === 'P2034' && attempt < maxAttempts) {
          continue;
        }
      }
      throw err;
    }
  }

  throw new AppError(409, 'CONFLICT', 'Unable to accept offer due to concurrent conflict');
}
