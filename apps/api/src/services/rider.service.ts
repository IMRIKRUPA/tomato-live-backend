import { AppError, setRiderGeoLocation } from '@tomato-live/shared';
import { env } from '../config/env';
import { getRedisClient } from '../db/redis';
import { getTrackingEventPublisher } from '../events/tracking.publisher';
import {
  findActiveOrderIdsForRider,
  findRiderById,
  recordRiderLocationAtomic,
} from '../repositories/rider.repository';
import { UpdateRiderLocationInput } from '../schemas/rider.schemas';

export interface RiderLocationUpdateResult {
  locationId: string;
  riderId: string;
  latitude: number;
  longitude: number;
  recordedAt: string;
  isOnline: boolean;
  lastLocationAt: string | null;
}

export async function ingestRiderLocation(
  riderId: string,
  input: UpdateRiderLocationInput,
): Promise<RiderLocationUpdateResult> {
  const existingRider = await findRiderById(riderId);
  if (!existingRider) {
    throw new AppError(404, 'NOT_FOUND', 'Rider not found');
  }

  const nowMs = Date.now();
  const recordedAt = input.timestamp ? new Date(input.timestamp) : new Date(nowMs);
  const offlineThresholdMs = env.RIDER_OFFLINE_SECONDS * 1000;
  const isFresh = nowMs - recordedAt.getTime() < offlineThresholdMs;

  const { locationId, rider } = await recordRiderLocationAtomic({
    riderId,
    latitude: input.latitude,
    longitude: input.longitude,
    recordedAt,
    markOnline: isFresh,
  });

  // Update Redis GEO only if this ping is fresh AND not older than the stored lastLocationAt.
  const isLatestPing =
    rider.lastLocationAt !== null &&
    recordedAt.getTime() >= rider.lastLocationAt.getTime();

  if (isFresh && isLatestPing) {
    const redis = getRedisClient();
    await setRiderGeoLocation(redis, {
      riderId,
      latitude: input.latitude,
      longitude: input.longitude,
      recordedAtMs: recordedAt.getTime(),
      ttlSeconds: env.RIDER_OFFLINE_SECONDS,
    });
  }

  // Publish location update through the clean event-publishing interface (Phase 7 plugs in SSE).
  const publisher = getTrackingEventPublisher();
  const activeOrderIds = await findActiveOrderIdsForRider(riderId);
  const recordedAtIso = recordedAt.toISOString();

  if (activeOrderIds.length > 0) {
    await Promise.all(
      activeOrderIds.map((orderId) =>
        publisher.publishRiderLocation({
          riderId,
          orderId,
          latitude: input.latitude,
          longitude: input.longitude,
          recordedAt: recordedAtIso,
        }),
      ),
    );
  } else {
    await publisher.publishRiderLocation({
      riderId,
      orderId: null,
      latitude: input.latitude,
      longitude: input.longitude,
      recordedAt: recordedAtIso,
    });
  }

  return {
    locationId,
    riderId: rider.id,
    latitude: input.latitude,
    longitude: input.longitude,
    recordedAt: recordedAtIso,
    isOnline: rider.isOnline,
    lastLocationAt: rider.lastLocationAt ? rider.lastLocationAt.toISOString() : null,
  };
}
