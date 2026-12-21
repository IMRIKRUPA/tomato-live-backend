import { Redis, removeRiderGeoLocations } from '@tomato-live/shared';
import { logger } from '../config/logger';
import { markStaleRidersOfflineInDb } from '../repositories/rider-availability.repository';

export interface RiderOfflineSweepOptions {
  redis: Redis;
  offlineThresholdSeconds: number;
  now?: Date;
}

export interface RiderOfflineSweepResult {
  markedOffline: number;
  riderIds: string[];
  cutoffIso: string;
}

/**
 * Idempotent sweep that marks riders offline after offlineThresholdSeconds
 * without a location update and removes those exact riders from Redis GEO.
 */
export async function runRiderOfflineSweep(
  options: RiderOfflineSweepOptions,
): Promise<RiderOfflineSweepResult> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - options.offlineThresholdSeconds * 1000);

  const riderIds = await markStaleRidersOfflineInDb(cutoff);

  if (riderIds.length > 0) {
    await removeRiderGeoLocations(options.redis, riderIds);
    logger.info(
      { markedOffline: riderIds.length, cutoffIso: cutoff.toISOString() },
      'Marked stale riders offline and removed from Redis GEO',
    );
  }

  return {
    markedOffline: riderIds.length,
    riderIds,
    cutoffIso: cutoff.toISOString(),
  };
}
