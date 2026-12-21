import Redis from 'ioredis';
import { REDIS_KEYS } from './constants';
import { Coordinates } from './geo';

export interface SetRiderGeoParams extends Coordinates {
  riderId: string;
  recordedAtMs: number;
  ttlSeconds: number;
}

export interface NearbyRiderMatch {
  riderId: string;
  distanceKm: number;
}

/**
 * Stores a rider's latest coordinates in Redis GEO (longitude first per Redis spec)
 * and updates their last-seen freshness key atomically in a pipeline.
 */
export async function setRiderGeoLocation(
  redis: Redis,
  params: SetRiderGeoParams,
): Promise<void> {
  const pipeline = redis.pipeline();
  pipeline.geoadd(
    REDIS_KEYS.RIDERS_GEO,
    params.longitude,
    params.latitude,
    params.riderId,
  );
  pipeline.set(
    REDIS_KEYS.riderLastSeen(params.riderId),
    String(params.recordedAtMs),
    'EX',
    Math.max(1, Math.ceil(params.ttlSeconds)),
  );
  await pipeline.exec();
}

export async function getRiderGeoPosition(
  redis: Redis,
  riderId: string,
): Promise<Coordinates | null> {
  const positions = await redis.geopos(REDIS_KEYS.RIDERS_GEO, riderId);
  const entry = positions[0];
  if (!entry || entry.length < 2) {
    return null;
  }
  const longitude = Number(entry[0]);
  const latitude = Number(entry[1]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return null;
  }
  return { latitude, longitude };
}

/**
 * Fetches Redis GEO coordinates for multiple riders in a single round-trip.
 */
export async function getRiderGeoPositions(
  redis: Redis,
  riderIds: string[],
): Promise<Map<string, Coordinates>> {
  const map = new Map<string, Coordinates>();
  if (riderIds.length === 0) return map;

  const positions = await redis.geopos(REDIS_KEYS.RIDERS_GEO, ...riderIds);
  for (let i = 0; i < riderIds.length; i++) {
    const entry = positions[i];
    if (!entry || entry.length < 2) continue;
    const longitude = Number(entry[0]);
    const latitude = Number(entry[1]);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
      map.set(riderIds[i], { latitude, longitude });
    }
  }
  return map;
}

export async function removeRiderGeoLocations(
  redis: Redis,
  riderIds: string[],
): Promise<void> {
  if (riderIds.length === 0) return;
  const pipeline = redis.pipeline();
  pipeline.zrem(REDIS_KEYS.RIDERS_GEO, ...riderIds);
  pipeline.del(...riderIds.map((id) => REDIS_KEYS.riderLastSeen(id)));
  await pipeline.exec();
}

/**
 * Searches Redis GEO for riders within radiusKm sorted nearest-first.
 */
export async function findNearbyRiders(
  redis: Redis,
  params: Coordinates & { radiusKm: number },
): Promise<NearbyRiderMatch[]> {
  const raw = (await redis.geosearch(
    REDIS_KEYS.RIDERS_GEO,
    'FROMLONLAT',
    params.longitude,
    params.latitude,
    'BYRADIUS',
    params.radiusKm,
    'km',
    'ASC',
    'WITHDIST',
  )) as Array<[string, string]>;

  return raw.map(([riderId, distStr]) => ({
    riderId,
    distanceKm: Number(distStr),
  }));
}
