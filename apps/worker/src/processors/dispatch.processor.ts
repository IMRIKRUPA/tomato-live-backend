import {
  DispatchJobData,
  findNearbyRiders,
  getRiderGeoPositions,
  haversineDistanceKm,
  OfferTimeoutJobData,
  Redis,
} from '@tomato-live/shared';
import { logger } from '../config/logger';
import {
  expireOfferAtomic,
  findCandidateRidersByIds,
  findPendingOfferForOrder,
  findPreviouslyOfferedRiderIds,
  getDispatchableOrderSnapshot,
  markOrderAwaitingDispatchIfUnassigned,
  reserveRiderAndCreateOfferAtomic,
} from '../repositories/dispatch.repository';

export interface DispatchProcessorOptions {
  redis: Redis;
  dispatchRadiusKm: number;
  offerTimeoutSeconds: number;
  riderOfflineSeconds: number;
  scheduleOfferTimeout?: (data: OfferTimeoutJobData, delayMs: number) => Promise<void>;
  now?: Date;
}

export type DispatchProcessorResult =
  | { status: 'offered'; offerId: string; riderId: string; distanceKm: number; expiresAt: string }
  | { status: 'already_offered'; offerId: string }
  | { status: 'no_riders'; markedAwaitingDispatch: boolean }
  | { status: 'skipped'; reason: string };

/**
 * Core asynchronous dispatch processor.
 * Uses Redis GEO for fast radius search, Haversine for exact ranking,
 * and PostgreSQL transactions/row-locks as the source of truth for capacity and offers.
 */
export async function processOrderDispatch(
  data: DispatchJobData,
  options: DispatchProcessorOptions,
): Promise<DispatchProcessorResult> {
  const now = options.now ?? new Date();
  const order = await getDispatchableOrderSnapshot(data.orderId);

  if (!order) {
    return { status: 'skipped', reason: 'order_not_found' };
  }
  if (order.assignedRiderId !== null || order.hasAssignment) {
    return { status: 'skipped', reason: 'already_assigned' };
  }
  if (order.status !== 'READY' && order.status !== 'AWAITING_DISPATCH') {
    return { status: 'skipped', reason: `status_${order.status}` };
  }

  // Handle duplicate dispatch jobs safely: if an unexpired pending offer exists, do nothing.
  const existingPending = await findPendingOfferForOrder(order.id);
  if (existingPending) {
    if (existingPending.expiresAt.getTime() > now.getTime()) {
      return { status: 'already_offered', offerId: existingPending.id };
    }
    // Overdue pending offer found; expire it atomically before searching again.
    await expireOfferAtomic({
      offerId: existingPending.id,
      orderId: existingPending.orderId,
      riderId: existingPending.riderId,
      now,
    });
  }

  const pickup = {
    latitude: order.pickupLatitude,
    longitude: order.pickupLongitude,
  };

  // Query Redis GEO within slightly padded radius, then apply exact Haversine cutoff.
  const nearby = await findNearbyRiders(options.redis, {
    latitude: pickup.latitude,
    longitude: pickup.longitude,
    radiusKm: options.dispatchRadiusKm * 1.05,
  });

  if (nearby.length === 0) {
    const marked = await markOrderAwaitingDispatchIfUnassigned(order.id);
    return { status: 'no_riders', markedAwaitingDispatch: marked };
  }

  const previouslyOffered = await findPreviouslyOfferedRiderIds(order.id);
  const candidateIds = nearby
    .map((m) => m.riderId)
    .filter((id) => !previouslyOffered.has(id));

  if (candidateIds.length === 0) {
    const marked = await markOrderAwaitingDispatchIfUnassigned(order.id);
    return { status: 'no_riders', markedAwaitingDispatch: marked };
  }

  const freshCutoff = new Date(now.getTime() - options.riderOfflineSeconds * 1000);
  const [eligibleRiders, geoPositions] = await Promise.all([
    findCandidateRidersByIds(candidateIds, freshCutoff),
    getRiderGeoPositions(options.redis, candidateIds),
  ]);

  const ranked = eligibleRiders
    .filter((r) => r.activeLoad + r.reservedLoad < r.capacity)
    .map((r) => {
      const pos = geoPositions.get(r.id);
      if (!pos) return null;
      const distanceKm = haversineDistanceKm(pickup, pos);
      if (distanceKm > options.dispatchRadiusKm) return null;
      return { riderId: r.id, distanceKm };
    })
    .filter((entry): entry is { riderId: string; distanceKm: number } => entry !== null)
    .sort((a, b) => {
      if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
      return a.riderId.localeCompare(b.riderId);
    });

  if (ranked.length === 0) {
    const marked = await markOrderAwaitingDispatchIfUnassigned(order.id);
    return { status: 'no_riders', markedAwaitingDispatch: marked };
  }

  const delayMs = options.offerTimeoutSeconds * 1000;
  const expiresAt = new Date(now.getTime() + delayMs);

  for (const candidate of ranked) {
    const attempt = await reserveRiderAndCreateOfferAtomic({
      orderId: order.id,
      riderId: candidate.riderId,
      expiresAt,
      freshCutoff,
    });

    if (attempt.kind === 'created') {
      if (options.scheduleOfferTimeout) {
        await options.scheduleOfferTimeout(
          {
            offerId: attempt.offerId,
            orderId: order.id,
            riderId: attempt.riderId,
          },
          delayMs,
        );
      }

      logger.info(
        {
          orderId: order.id,
          offerId: attempt.offerId,
          riderId: attempt.riderId,
          distanceKm: Number(candidate.distanceKm.toFixed(3)),
          expiresAt: attempt.expiresAt.toISOString(),
        },
        'Created dispatch offer for nearest eligible rider',
      );

      return {
        status: 'offered',
        offerId: attempt.offerId,
        riderId: attempt.riderId,
        distanceKm: candidate.distanceKm,
        expiresAt: attempt.expiresAt.toISOString(),
      };
    }

    if (attempt.kind === 'already_offered') {
      return { status: 'already_offered', offerId: attempt.offerId };
    }

    if (attempt.kind === 'order_unavailable') {
      return { status: 'skipped', reason: 'order_unavailable' };
    }
    // Otherwise rider_ineligible (race took capacity or went offline); try next rider.
  }

  const marked = await markOrderAwaitingDispatchIfUnassigned(order.id);
  return { status: 'no_riders', markedAwaitingDispatch: marked };
}
