import { DispatchJobData, OfferTimeoutJobData } from '@tomato-live/shared';
import { logger } from '../config/logger';
import {
  expireOfferAtomic,
  findOverduePendingOffers,
  getDispatchableOrderSnapshot,
} from '../repositories/dispatch.repository';

export interface OfferTimeoutProcessorOptions {
  scheduleRedispatch?: (data: DispatchJobData) => Promise<void>;
  now?: Date;
}

export type OfferTimeoutProcessorResult =
  | { status: 'expired'; offerId: string; orderId: string; riderId: string; redispatched: boolean }
  | { status: 'skipped' }
  | { status: 'not_expired' };

/**
 * Safely expires a single unaccepted offer after timeout.
 * Releases reserved_load at most once and triggers next-rider dispatch when eligible.
 */
export async function processOfferTimeout(
  data: OfferTimeoutJobData,
  options: OfferTimeoutProcessorOptions = {},
): Promise<OfferTimeoutProcessorResult> {
  const now = options.now ?? new Date();
  const result = await expireOfferAtomic({
    offerId: data.offerId,
    orderId: data.orderId,
    riderId: data.riderId,
    now,
  });

  if (result.kind !== 'expired') {
    return { status: result.kind };
  }

  let redispatched = false;
  if (result.shouldRedispatch && options.scheduleRedispatch) {
    const order = await getDispatchableOrderSnapshot(result.orderId);
    if (order && !order.hasAssignment && order.assignedRiderId === null) {
      await options.scheduleRedispatch({
        orderId: order.id,
        restaurantId: order.restaurantId,
        pickupLatitude: order.pickupLatitude,
        pickupLongitude: order.pickupLongitude,
        afterOfferId: result.offerId,
      });
      redispatched = true;
    }
  }

  logger.info(
    {
      offerId: result.offerId,
      orderId: result.orderId,
      riderId: result.riderId,
      redispatched,
    },
    'Expired unaccepted dispatch offer and released rider reservation',
  );

  return {
    status: 'expired',
    offerId: result.offerId,
    orderId: result.orderId,
    riderId: result.riderId,
    redispatched,
  };
}

/**
 * Recovery sweep for overdue PENDING offers in case a worker restarted or missed a delayed job.
 */
export async function runOverdueOffersSweep(
  options: OfferTimeoutProcessorOptions = {},
): Promise<{ processed: number; expired: number }> {
  const now = options.now ?? new Date();
  const overdue = await findOverduePendingOffers(now);
  let expired = 0;

  for (const offer of overdue) {
    const res = await processOfferTimeout(
      {
        offerId: offer.id,
        orderId: offer.orderId,
        riderId: offer.riderId,
      },
      { ...options, now },
    );
    if (res.status === 'expired') {
      expired += 1;
    }
  }

  return { processed: overdue.length, expired };
}
