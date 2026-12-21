import { AppError } from '@tomato-live/shared';
import { getTrackingEventPublisher } from '../events/tracking.publisher';
import {
  acceptDispatchOffer,
  AcceptOfferResult,
  ActiveOfferSummary,
  listActiveOffersForRider,
} from '../repositories/offer.repository';
import { findRiderById } from '../repositories/rider.repository';

export async function getRiderOffers(riderId: string): Promise<{ offers: ActiveOfferSummary[] }> {
  const rider = await findRiderById(riderId);
  if (!rider) {
    throw new AppError(404, 'NOT_FOUND', 'Rider not found');
  }

  const offers = await listActiveOffersForRider(riderId);
  return { offers };
}

export async function acceptRiderOffer(
  riderId: string,
  offerId: string,
): Promise<AcceptOfferResult> {
  const result = await acceptDispatchOffer(riderId, offerId);

  // Publish assignment event strictly AFTER the DB transaction commits.
  // Skip duplicate emission on idempotent replay.
  if (!result.idempotent_replay) {
    const trackingPublisher = getTrackingEventPublisher();
    if (trackingPublisher.publishRiderAssignment) {
      await trackingPublisher.publishRiderAssignment({
        orderId: result.order_id,
        riderId: result.rider_id,
        assignedAt: result.assigned_at,
      });
    }
  }

  return result;
}
