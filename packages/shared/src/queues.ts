export interface DispatchJobData {
  orderId: string;
  restaurantId: string;
  pickupLatitude: number;
  pickupLongitude: number;
  attempt?: number;
  afterOfferId?: string;
}

export interface OfferTimeoutJobData {
  offerId: string;
  orderId: string;
  riderId: string;
}

/**
 * BullMQ custom job IDs must not contain colons (:).
 * These helpers generate deterministic, collision-safe IDs for deduplication.
 */
export function buildDispatchJobId(orderId: string, afterOfferId?: string): string {
  return afterOfferId
    ? `dispatch-${orderId}-after-${afterOfferId}`
    : `dispatch-${orderId}`;
}

export function buildOfferTimeoutJobId(offerId: string): string {
  return `offer-timeout-${offerId}`;
}

export const DISPATCH_JOB_DEFAULTS = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 1000,
  },
  removeOnComplete: 500,
  removeOnFail: 500,
} as const;
