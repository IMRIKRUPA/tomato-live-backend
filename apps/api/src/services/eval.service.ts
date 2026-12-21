import crypto from 'node:crypto';
import { REDIS_KEYS } from '@tomato-live/shared';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { prisma } from '../db/prisma';
import { getRedisClient } from '../db/redis';
import { EvalActorsInput } from '../schemas/eval.schemas';
import { signAccessToken } from '../utils/jwt';
import { hashPassword } from '../utils/password';

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

/**
 * Deterministic golden-angle offset within ~0.15–1.5 km around the center point
 * so all spawned riders/restaurants sit cleanly inside the default 5 km dispatch radius.
 */
function offsetNear(
  centerLat: number,
  centerLng: number,
  index: number,
  total: number,
): { latitude: number; longitude: number } {
  const safeTotal = Math.max(1, total);
  const fraction = (index + 1) / safeTotal;
  const radiusKm = 0.15 + Math.sqrt(fraction) * 1.35;
  const angle = index * 2.399963229728653; // golden angle in radians

  const deltaLat = (radiusKm * Math.cos(angle)) / 111.32;
  const lngScale = Math.max(0.2, Math.cos((centerLat * Math.PI) / 180));
  const deltaLng = (radiusKm * Math.sin(angle)) / (111.32 * lngScale);

  const latitude = Math.max(-89.9, Math.min(89.9, Number((centerLat + deltaLat).toFixed(6))));
  const longitude = Math.max(-179.9, Math.min(179.9, Number((centerLng + deltaLng).toFixed(6))));
  return { latitude, longitude };
}

/**
 * Creates real PostgreSQL actors (riders, restaurants with default menu item, customers),
 * initializes rider locations in PostgreSQL + Redis GEO, and returns valid JWT tokens.
 *
 * Security:
 * - Never logs passwords or JWT tokens.
 * - Uses unique cryptographically random passwords per actor.
 * - Each call uses a unique batch prefix so repeated calls stay isolated and collision-free.
 */
export async function createEvalActors(input: EvalActorsInput): Promise<EvalActorsResponse> {
  const batchId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const emailDomain = 'eval.tomato.local';
  const now = new Date();
  const nowMs = now.getTime();

  // Generate unique random passwords and hash them in parallel batches
  const hashBatch = async (count: number): Promise<string[]> => {
    const results: string[] = [];
    const chunkSize = 20;
    for (let i = 0; i < count; i += chunkSize) {
      const len = Math.min(chunkSize, count - i);
      const chunk = await Promise.all(
        Array.from({ length: len }, () =>
          hashPassword(crypto.randomBytes(18).toString('base64url')),
        ),
      );
      results.push(...chunk);
    }
    return results;
  };

  const [riderHashes, restaurantHashes, customerHashes] = await Promise.all([
    hashBatch(input.riders),
    hashBatch(input.restaurants),
    hashBatch(input.customers),
  ]);

  const created = await prisma.$transaction(async (tx) => {
    const riders: Array<{ id: string; userId: string; capacity: number; lat: number; lng: number }> = [];
    const restaurants: Array<{ id: string; userId: string }> = [];
    const customers: Array<{ id: string; userId: string }> = [];

    for (let i = 0; i < input.riders; i++) {
      const coords = offsetNear(input.near.lat, input.near.lng, i, input.riders);
      const user = await tx.user.create({
        data: {
          name: `Eval Rider ${i + 1}`,
          email: `rider.${batchId}.${i}@${emailDomain}`,
          passwordHash: riderHashes[i],
          role: 'RIDER',
        },
        select: { id: true },
      });
      const rider = await tx.rider.create({
        data: {
          userId: user.id,
          capacity: input.rider_capacity,
          activeLoad: 0,
          reservedLoad: 0,
          isOnline: true,
          lastLocationAt: now,
        },
        select: { id: true, capacity: true },
      });
      await tx.riderLocation.create({
        data: {
          riderId: rider.id,
          latitude: coords.latitude,
          longitude: coords.longitude,
          recordedAt: now,
        },
      });
      riders.push({
        id: rider.id,
        userId: user.id,
        capacity: rider.capacity,
        lat: coords.latitude,
        lng: coords.longitude,
      });
    }

    for (let i = 0; i < input.restaurants; i++) {
      const coords = offsetNear(input.near.lat, input.near.lng, i, input.restaurants);
      const user = await tx.user.create({
        data: {
          name: `Eval Restaurant Owner ${i + 1}`,
          email: `restaurant.${batchId}.${i}@${emailDomain}`,
          passwordHash: restaurantHashes[i],
          role: 'RESTAURANT',
        },
        select: { id: true },
      });
      const restaurant = await tx.restaurant.create({
        data: {
          userId: user.id,
          name: `Eval Kitchen ${i + 1}`,
          latitude: coords.latitude,
          longitude: coords.longitude,
        },
        select: { id: true },
      });
      // Seed a default menu item so orders can be placed with trusted server-side pricing
      await tx.menuItem.create({
        data: {
          restaurantId: restaurant.id,
          name: 'Eval Combo Meal',
          price: '250.00',
          isAvailable: true,
        },
      });
      restaurants.push({ id: restaurant.id, userId: user.id });
    }

    for (let i = 0; i < input.customers; i++) {
      const user = await tx.user.create({
        data: {
          name: `Eval Customer ${i + 1}`,
          email: `customer.${batchId}.${i}@${emailDomain}`,
          passwordHash: customerHashes[i],
          role: 'CUSTOMER',
        },
        select: { id: true },
      });
      const customer = await tx.customer.create({
        data: { userId: user.id },
        select: { id: true },
      });
      customers.push({ id: customer.id, userId: user.id });
    }

    return { riders, restaurants, customers };
  }, { timeout: 30_000 });

  // Populate Redis GEO and last_seen keys in a single pipeline after DB commit
  if (created.riders.length > 0) {
    const redis = getRedisClient();
    const pipeline = redis.pipeline();
    const ttlSeconds = Math.max(1, Math.ceil(env.RIDER_OFFLINE_SECONDS));

    for (const rider of created.riders) {
      pipeline.geoadd(REDIS_KEYS.RIDERS_GEO, rider.lng, rider.lat, rider.id);
      pipeline.set(REDIS_KEYS.riderLastSeen(rider.id), String(nowMs), 'EX', ttlSeconds);
    }
    await pipeline.exec();
  }

  logger.info(
    {
      batchId,
      riders: created.riders.length,
      restaurants: created.restaurants.length,
      customers: created.customers.length,
      riderCapacity: input.rider_capacity,
    },
    'Created evaluation actors batch',
  );

  // Exact response contract required by automated assessment
  return {
    riders: created.riders.map((r) => ({
      id: r.id,
      token: signAccessToken({ sub: r.userId, role: 'RIDER', riderId: r.id }),
      capacity: r.capacity,
    })),
    restaurants: created.restaurants.map((r) => ({
      id: r.id,
      token: signAccessToken({ sub: r.userId, role: 'RESTAURANT', restaurantId: r.id }),
    })),
    customers: created.customers.map((c) => ({
      id: c.id,
      token: signAccessToken({ sub: c.userId, role: 'CUSTOMER', customerId: c.id }),
    })),
  };
}
