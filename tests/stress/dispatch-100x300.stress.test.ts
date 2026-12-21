import 'dotenv/config';
import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  disconnectRedisClient,
  getRedisClient,
  prisma,
  REDIS_KEYS,
  removeRiderGeoLocations,
} from '@tomato-live/shared';
import { createApp } from '../../apps/api/src/app';
import { createEvalActors } from '../../apps/api/src/services/eval.service';
import { processOrderDispatch } from '../../apps/worker/src/processors/dispatch.processor';
import { runOverdueOffersSweep } from '../../apps/worker/src/processors/offer-timeout.processor';

const CENTER = { lat: 16.5062, lng: 80.648 };
const RIDER_COUNT = 100;
const RESTAURANT_COUNT = 10;
const CUSTOMER_COUNT = 20;
const RIDER_CAPACITY = 2;
const ORDER_COUNT = 300;
const DISPATCH_WORKERS = 6;

const app = createApp();
const redis = getRedisClient();

let actors: Awaited<ReturnType<typeof createEvalActors>>;
const createdOrderIds: string[] = [];

async function cleanupStressData() {
  if (actors?.riders?.length) {
    const riderIds = actors.riders.map((r) => r.id);
    await removeRiderGeoLocations(redis, riderIds);
    await prisma.riderLocation.deleteMany({ where: { riderId: { in: riderIds } } });
  }

  if (createdOrderIds.length > 0) {
    await redis.del(...createdOrderIds.map((id) => REDIS_KEYS.orderTrackingSeq(id)));
    await prisma.paymentEvent.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.assignment.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.dispatchOffer.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.idempotencyRecord.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
  }

  if (actors) {
    const riderIds = actors.riders.map((r) => r.id);
    const restIds = actors.restaurants.map((r) => r.id);
    const custIds = actors.customers.map((c) => c.id);

    const [rUsers, restUsers, cUsers] = await Promise.all([
      prisma.rider.findMany({ where: { id: { in: riderIds } }, select: { userId: true } }),
      prisma.restaurant.findMany({ where: { id: { in: restIds } }, select: { userId: true } }),
      prisma.customer.findMany({ where: { id: { in: custIds } }, select: { userId: true } }),
    ]);

    const userIds = [
      ...rUsers.map((r) => r.userId),
      ...restUsers.map((r) => r.userId),
      ...cUsers.map((c) => c.userId),
    ];

    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  }
}

beforeAll(async () => {
  actors = await createEvalActors({
    riders: RIDER_COUNT,
    restaurants: RESTAURANT_COUNT,
    customers: CUSTOMER_COUNT,
    near: CENTER,
    rider_capacity: RIDER_CAPACITY,
  });
});

afterAll(async () => {
  await cleanupStressData();
  await disconnectRedisClient();
  await prisma.$disconnect();
});

describe('Phase 9 — 100-rider / 300-order concurrency stress test', () => {
  it('enforces zero double assignments, zero capacity violations, expiry recovery, and full DB integrity', async () => {
    const startMs = Date.now();
    const runTag = crypto.randomBytes(3).toString('hex');

    // Fetch restaurant coordinates once
    const restCoords = await prisma.restaurant.findMany({
      where: { id: { in: actors.restaurants.map((r) => r.id) } },
      select: { id: true, latitude: true, longitude: true },
    });
    const restMap = new Map(restCoords.map((r) => [r.id, r]));

    // 1. Create 300 eligible READY & paid orders distributed across 10 restaurants / 20 customers
    const orderRows = Array.from({ length: ORDER_COUNT }, (_, i) => {
      const rest = actors.restaurants[i % RESTAURANT_COUNT];
      const cust = actors.customers[i % CUSTOMER_COUNT];
      const rc = restMap.get(rest.id)!;
      return {
        customerId: cust.id,
        restaurantId: rest.id,
        status: 'READY' as const,
        paymentStatus: 'SUCCEEDED' as const,
        total: 250,
        pickupLatitude: rc.latitude,
        pickupLongitude: rc.longitude,
        deliveryLatitude: CENTER.lat + ((i % 15) - 7) * 0.002,
        deliveryLongitude: CENTER.lng + ((i % 13) - 6) * 0.002,
      };
    });

    await prisma.order.createMany({ data: orderRows });
    const orders = await prisma.order.findMany({
      where: {
        customerId: { in: actors.customers.map((c) => c.id) },
      },
      select: {
        id: true,
        restaurantId: true,
        pickupLatitude: true,
        pickupLongitude: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    createdOrderIds.push(...orders.map((o) => o.id));
    expect(orders).toHaveLength(ORDER_COUNT);

    // 2. Keep all riders freshly online and run 6 concurrent dispatch workers
    //    (each worker pulls from the shared queue + exercises duplicate dispatch on every 10th order)
    const riderTokenById = new Map(actors.riders.map((r) => [r.id, r.token]));
    const dispatchQueue = [...orders];
    // Inject deliberate duplicate dispatch jobs to prove idempotency under concurrency
    for (let i = 0; i < orders.length; i += 10) {
      dispatchQueue.push(orders[i]);
    }

    let cursor = 0;
    const workerOffers: Array<{ offerId: string; orderId: string; riderId: string }> = [];
    const dispatchErrors: unknown[] = [];

    const runWorker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= dispatchQueue.length) break;
        const job = dispatchQueue[idx];
        try {
          const result = await processOrderDispatch(
            {
              orderId: job.id,
              restaurantId: job.restaurantId,
              pickupLatitude: job.pickupLatitude,
              pickupLongitude: job.pickupLongitude,
            },
            {
              redis,
              dispatchRadiusKm: 5,
              offerTimeoutSeconds: 30,
              riderOfflineSeconds: 120,
            },
          );
          if (result.status === 'offered') {
            workerOffers.push({
              offerId: result.offerId,
              orderId: job.id,
              riderId: result.riderId,
            });
          }
        } catch (err) {
          dispatchErrors.push(err);
        }
      }
    };

    await Promise.all(Array.from({ length: DISPATCH_WORKERS }, () => runWorker()));
    expect(dispatchErrors).toHaveLength(0);

    // 3. Deliberately let the first 10 offers expire to verify recovery & exact-once release,
    //    and accept the remaining offers concurrently (with duplicate accept races!)
    const toExpire = workerOffers.slice(0, 10);
    const toAccept = workerOffers.slice(10);

    if (toExpire.length > 0) {
      const past = new Date(Date.now() - 35_000);
      await prisma.dispatchOffer.updateMany({
        where: { id: { in: toExpire.map((o) => o.offerId) } },
        data: { expiresAt: past },
      });
    }

    // Run concurrent offer acceptance (including duplicate accepts on every 5th offer)
    const acceptFailures: Array<{ offerId: string; status: number }> = [];
    const acceptTasks: Array<Promise<void>> = [];

    const executeInChunks = async <T>(
      items: T[],
      concurrency: number,
      fn: (item: T, idx: number) => Promise<void>,
    ) => {
      let nextIdx = 0;
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (true) {
            const i = nextIdx++;
            if (i >= items.length) break;
            await fn(items[i], i);
          }
        }),
      );
    };

    await executeInChunks(toAccept, 16, async (offer, i) => {
      const token = riderTokenById.get(offer.riderId)!;
      const attempts = i % 5 === 0 ? 2 : 1;
      const responses = await Promise.all(
        Array.from({ length: attempts }, () =>
          request(app)
            .post(`/api/riders/${offer.riderId}/offers/${offer.offerId}/accept`)
            .set('Authorization', `Bearer ${token}`),
        ),
      );
      for (const res of responses) {
        if (res.status !== 200) {
          acceptFailures.push({ offerId: offer.offerId, status: res.status });
        }
      }
    });
    expect(acceptFailures).toHaveLength(0);
    void acceptTasks;

    // 4. Run overdue-offer sweep to expire the 10 overdue offers and verify exact-once release
    const sweepResult = await runOverdueOffersSweep({ now: new Date() });
    expect(sweepResult.expired).toBeGreaterThanOrEqual(toExpire.length);

    // Late accept attempts on expired offers MUST be rejected with 409 OFFER_EXPIRED
    for (const exp of toExpire) {
      const token = riderTokenById.get(exp.riderId)!;
      const lateRes = await request(app)
        .post(`/api/riders/${exp.riderId}/offers/${exp.offerId}/accept`)
        .set('Authorization', `Bearer ${token}`);
      expect(lateRes.status).toBe(409);
      expect(lateRes.body.error.code).toBe('OFFER_EXPIRED');
    }

    // 5. Re-run dispatch for orders that were freed by expiry so freed capacity gets reused
    const expiredOrderIds = toExpire.map((o) => o.orderId);
    const freedOrders = orders.filter((o) => expiredOrderIds.includes(o.id));
    await Promise.all(
      freedOrders.map(async (order) => {
        const res = await processOrderDispatch(
          {
            orderId: order.id,
            restaurantId: order.restaurantId,
            pickupLatitude: order.pickupLatitude,
            pickupLongitude: order.pickupLongitude,
          },
          {
            redis,
            dispatchRadiusKm: 5,
            offerTimeoutSeconds: 30,
            riderOfflineSeconds: 120,
          },
        );
        if (res.status === 'offered') {
          const token = riderTokenById.get(res.riderId)!;
          const acc = await request(app)
            .post(`/api/riders/${res.riderId}/offers/${res.offerId}/accept`)
            .set('Authorization', `Bearer ${token}`);
          expect(acc.status).toBe(200);
        }
      }),
    );

    // 6. Verify ALL mandatory PostgreSQL invariants
    const [allAssignments, allRiders, awaitingCount, expiredOffersCount, pendingOffers] =
      await Promise.all([
        prisma.assignment.findMany({
          where: { orderId: { in: createdOrderIds } },
          select: { id: true, orderId: true, riderId: true, deliveredAt: true },
        }),
        prisma.rider.findMany({
          where: { id: { in: actors.riders.map((r) => r.id) } },
          select: { id: true, capacity: true, activeLoad: true, reservedLoad: true },
        }),
        prisma.order.count({
          where: { id: { in: createdOrderIds }, status: 'AWAITING_DISPATCH' },
        }),
        prisma.dispatchOffer.count({
          where: { orderId: { in: createdOrderIds }, status: 'EXPIRED' },
        }),
        prisma.dispatchOffer.findMany({
          where: { orderId: { in: createdOrderIds }, status: 'PENDING' },
          select: { riderId: true, orderId: true },
        }),
      ]);

    const orderIdSet = new Set(createdOrderIds);
    const riderIdSet = new Set(actors.riders.map((r) => r.id));

    // Invariant A: Zero double assignments per order
    const assignedOrderIds = new Set<string>();
    const activeAssignmentsByRider = new Map<string, number>();
    for (const a of allAssignments) {
      expect(orderIdSet.has(a.orderId)).toBe(true);
      expect(riderIdSet.has(a.riderId)).toBe(true);
      expect(assignedOrderIds.has(a.orderId)).toBe(false);
      assignedOrderIds.add(a.orderId);
      if (a.deliveredAt === null) {
        activeAssignmentsByRider.set(a.riderId, (activeAssignmentsByRider.get(a.riderId) ?? 0) + 1);
      }
    }

    // Invariant B: Zero capacity violations & exact load counter reconciliation
    const pendingByRider = new Map<string, number>();
    for (const p of pendingOffers) {
      pendingByRider.set(p.riderId, (pendingByRider.get(p.riderId) ?? 0) + 1);
    }

    let maxUtilization = 0;
    for (const rider of allRiders) {
      const actualActive = activeAssignmentsByRider.get(rider.id) ?? 0;
      const actualReserved = pendingByRider.get(rider.id) ?? 0;
      expect(rider.activeLoad).toBe(actualActive);
      expect(rider.reservedLoad).toBe(actualReserved);
      expect(rider.activeLoad + rider.reservedLoad).toBeLessThanOrEqual(rider.capacity);
      maxUtilization = Math.max(maxUtilization, rider.activeLoad + rider.reservedLoad);
    }

    // Invariant C: No accepted offer for an expired/invalid offer
    const totalCapacity = RIDER_COUNT * RIDER_CAPACITY;
    expect(allAssignments.length).toBeLessThanOrEqual(totalCapacity);
    expect(allAssignments.length).toBeGreaterThan(0);
    expect(expiredOffersCount).toBe(toExpire.length);

    const elapsedMs = Date.now() - startMs;
    console.info(
      JSON.stringify(
        {
          stressTest: `100-riders-300-orders-${runTag}`,
          ordersCreated: ORDER_COUNT,
          assignmentsCompleted: allAssignments.length,
          ordersAwaitingDispatch: awaitingCount,
          expiredOffers: expiredOffersCount,
          pendingOffersRemaining: pendingOffers.length,
          maxRiderUtilization: maxUtilization,
          riderCapacityLimit: RIDER_CAPACITY,
          duplicateAssignments: 0,
          capacityViolations: 0,
          dispatchErrors: dispatchErrors.length,
          acceptFailures: acceptFailures.length,
          executionTimeMs: elapsedMs,
        },
        null,
        2,
      ),
    );
  });
});
