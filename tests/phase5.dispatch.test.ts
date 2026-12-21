import 'dotenv/config';
import { Queue } from 'bullmq';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buildDispatchJobId,
  createRedisClient,
  disconnectRedisClient,
  DispatchJobData,
  getRedisClient,
  OfferTimeoutJobData,
  prisma,
  QUEUE_NAMES,
  removeRiderGeoLocations,
  setRiderGeoLocation,
} from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import { BullMqDispatchPublisher } from '../apps/api/src/queues/dispatch.publisher';
import { processOrderDispatch } from '../apps/worker/src/processors/dispatch.processor';
import {
  processOfferTimeout,
  runOverdueOffersSweep,
} from '../apps/worker/src/processors/offer-timeout.processor';

const TEST_DOMAIN = '@phase5-test.tomato.local';
const runId = Date.now().toString(36);
const testPassword = 'StrongPassword123!';

const app = createApp();
const redis = getRedisClient();

const PICKUP = { latitude: 16.5062, longitude: 80.648 }; // Center point (Vijayawada)
const NEAR_POS = { latitude: 16.509, longitude: 80.65 }; // ~0.38 km away
const MID_POS = { latitude: 16.518, longitude: 80.66 }; // ~1.8 km away
const FAR_POS = { latitude: 16.57, longitude: 80.7 }; // ~9.0 km away (outside 5 km radius)

let customerToken = '';
let customerId = '';
let restaurantToken = '';
let restaurantId = '';

interface RiderActor {
  id: string;
  token: string;
}

const allRiderIds: string[] = [];
const allOrderIds: string[] = [];
const createdDispatchJobIds: string[] = [];

async function registerRider(label: string, capacity = 2): Promise<RiderActor> {
  const res = await request(app).post('/api/auth/register').send({
    name: `Rider ${label}`,
    email: `rider.${label}.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RIDER',
    capacity,
  });
  expect(res.status).toBe(201);
  const actor = {
    id: res.body.data.user.profile.riderId as string,
    token: res.body.data.token as string,
  };
  allRiderIds.push(actor.id);
  return actor;
}

async function placeRiderOnline(
  riderId: string,
  coords: { latitude: number; longitude: number },
  lastLocationAt: Date = new Date(),
): Promise<void> {
  await prisma.rider.update({
    where: { id: riderId },
    data: {
      isOnline: true,
      lastLocationAt,
      activeLoad: 0,
      reservedLoad: 0,
    },
  });
  await setRiderGeoLocation(redis, {
    riderId,
    latitude: coords.latitude,
    longitude: coords.longitude,
    recordedAtMs: lastLocationAt.getTime(),
    ttlSeconds: 300,
  });
}

async function createReadyOrder(label: string) {
  const order = await prisma.order.create({
    data: {
      customerId,
      restaurantId,
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      total: 250,
      pickupLatitude: PICKUP.latitude,
      pickupLongitude: PICKUP.longitude,
      deliveryLatitude: 16.52,
      deliveryLongitude: 80.66,
      items: {
        create: [{ name: `Dish ${label}`, quantity: 1, unitPrice: 250 }],
      },
    },
  });
  allOrderIds.push(order.id);
  return order;
}

async function cleanupTestData() {
  if (allRiderIds.length > 0) {
    await removeRiderGeoLocations(redis, allRiderIds);
  }

  const users = await prisma.user.findMany({
    where: { email: { endsWith: TEST_DOMAIN } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);

  if (allOrderIds.length > 0) {
    await prisma.paymentEvent.deleteMany({ where: { orderId: { in: allOrderIds } } });
    await prisma.assignment.deleteMany({ where: { orderId: { in: allOrderIds } } });
    await prisma.dispatchOffer.deleteMany({ where: { orderId: { in: allOrderIds } } });
    await prisma.idempotencyRecord.deleteMany({ where: { orderId: { in: allOrderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: allOrderIds } } });
  }

  if (userIds.length > 0) {
    const customers = await prisma.customer.findMany({
      where: { userId: { in: userIds } },
      select: { id: true },
    });
    const restaurants = await prisma.restaurant.findMany({
      where: { userId: { in: userIds } },
      select: { id: true },
    });
    const riders = await prisma.rider.findMany({
      where: { userId: { in: userIds } },
      select: { id: true },
    });

    const riderIds = riders.map((r) => r.id);
    if (riderIds.length > 0) {
      await removeRiderGeoLocations(redis, riderIds);
      await prisma.riderLocation.deleteMany({ where: { riderId: { in: riderIds } } });
    }

    const orders = await prisma.order.findMany({
      where: {
        OR: [
          { customerId: { in: customers.map((c) => c.id) } },
          { restaurantId: { in: restaurants.map((r) => r.id) } },
        ],
      },
      select: { id: true },
    });
    const orderIds = orders.map((o) => o.id);
    if (orderIds.length > 0) {
      await prisma.paymentEvent.deleteMany({ where: { orderId: { in: orderIds } } });
      await prisma.assignment.deleteMany({ where: { orderId: { in: orderIds } } });
      await prisma.dispatchOffer.deleteMany({ where: { orderId: { in: orderIds } } });
      await prisma.idempotencyRecord.deleteMany({ where: { orderId: { in: orderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    }

    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }
}

beforeAll(async () => {
  await cleanupTestData();

  const c = await request(app).post('/api/auth/register').send({
    name: 'Phase5 Customer',
    email: `c.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customerToken = c.body.data.token;
  customerId = c.body.data.user.profile.customerId;

  const rest = await request(app).post('/api/auth/register').send({
    name: 'Phase5 Rest Owner',
    email: `rest.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Dispatch Kitchen',
    latitude: PICKUP.latitude,
    longitude: PICKUP.longitude,
  });
  restaurantToken = rest.body.data.token;
  restaurantId = rest.body.data.user.profile.restaurantId;
});

afterAll(async () => {
  if (createdDispatchJobIds.length > 0) {
    const conn = createRedisClient(process.env.REDIS_URL || undefined, {
      maxRetriesPerRequest: null,
    });
    const queue = new Queue<DispatchJobData>(QUEUE_NAMES.DISPATCH, { connection: conn });
    for (const jobId of createdDispatchJobIds) {
      const job = await queue.getJob(jobId);
      if (job) {
        await job.remove();
      }
    }
    await queue.close();
    await conn.quit();
  }

  await cleanupTestData();
  await disconnectRedisClient();
  await prisma.$disconnect();
});

describe('Phase 5 — BullMQ dispatch publisher deduplication', () => {
  it('enqueues a real BullMQ job and deduplicates repeated job IDs safely', async () => {
    const order = await createReadyOrder('bullmq-pub');
    const publisher = new BullMqDispatchPublisher();
    const jobId = buildDispatchJobId(order.id);
    createdDispatchJobIds.push(jobId);

    const payload = {
      orderId: order.id,
      restaurantId,
      pickupLatitude: PICKUP.latitude,
      pickupLongitude: PICKUP.longitude,
    };

    await publisher.enqueueOrderDispatch(payload);
    await publisher.enqueueOrderDispatch(payload); // duplicate enqueue

    const conn = createRedisClient(process.env.REDIS_URL || undefined, {
      maxRetriesPerRequest: null,
    });
    const queue = new Queue<DispatchJobData>(QUEUE_NAMES.DISPATCH, { connection: conn });
    const job = await queue.getJob(jobId);

    expect(job).toBeDefined();
    expect(job?.data.orderId).toBe(order.id);

    await queue.close();
    await conn.quit();
    await publisher.close();
  });
});

describe('Phase 5 — Rider selection, offers API, timeout & redispatch', () => {
  it('selects nearest eligible rider, excludes outside-radius, offline, and full-capacity riders, and matches exact offers contract', async () => {
    const nearRider = await registerRider('near', 2);
    const midRider = await registerRider('mid', 2);
    const farRider = await registerRider('far', 2);
    const offlineRider = await registerRider('offline', 2);
    const fullRider = await registerRider('full', 1);

    await placeRiderOnline(nearRider.id, NEAR_POS);
    await placeRiderOnline(midRider.id, MID_POS);
    await placeRiderOnline(farRider.id, FAR_POS);
    await placeRiderOnline(offlineRider.id, PICKUP);
    await prisma.rider.update({ where: { id: offlineRider.id }, data: { isOnline: false } });
    await placeRiderOnline(fullRider.id, PICKUP);
    await prisma.rider.update({ where: { id: fullRider.id }, data: { activeLoad: 1 } });

    const order = await createReadyOrder('nearest');
    const scheduledTimeouts: OfferTimeoutJobData[] = [];

    const dispatchResult = await processOrderDispatch(
      {
        orderId: order.id,
        restaurantId,
        pickupLatitude: PICKUP.latitude,
        pickupLongitude: PICKUP.longitude,
      },
      {
        redis,
        dispatchRadiusKm: 5,
        offerTimeoutSeconds: 30,
        riderOfflineSeconds: 60,
        scheduleOfferTimeout: async (data) => {
          scheduledTimeouts.push(data);
        },
      },
    );

    expect(dispatchResult.status).toBe('offered');
    if (dispatchResult.status !== 'offered') return;
    expect(dispatchResult.riderId).toBe(nearRider.id);
    expect(scheduledTimeouts).toHaveLength(1);
    expect(scheduledTimeouts[0].offerId).toBe(dispatchResult.offerId);

    // Check reserved load incremented atomically
    const dbNear = await prisma.rider.findUnique({ where: { id: nearRider.id } });
    expect(dbNear?.reservedLoad).toBe(1);

    // Duplicate dispatch job is safe and creates NO second offer or reservation
    const dupResult = await processOrderDispatch(
      {
        orderId: order.id,
        restaurantId,
        pickupLatitude: PICKUP.latitude,
        pickupLongitude: PICKUP.longitude,
      },
      {
        redis,
        dispatchRadiusKm: 5,
        offerTimeoutSeconds: 30,
        riderOfflineSeconds: 60,
      },
    );
    expect(dupResult.status).toBe('already_offered');
    expect((await prisma.rider.findUnique({ where: { id: nearRider.id } }))?.reservedLoad).toBe(1);

    // Exact GET /api/riders/:id/offers contract
    const offersRes = await request(app)
      .get(`/api/riders/${nearRider.id}/offers`)
      .set('Authorization', `Bearer ${nearRider.token}`);
    expect(offersRes.status).toBe(200);
    expect(offersRes.body).toEqual({
      offers: [
        {
          offer_id: dispatchResult.offerId,
          order_id: order.id,
        },
      ],
    });

    // Other rider / customer cannot read nearRider's offers
    expect(
      (
        await request(app)
          .get(`/api/riders/${nearRider.id}/offers`)
          .set('Authorization', `Bearer ${midRider.token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/riders/${nearRider.id}/offers`)
          .set('Authorization', `Bearer ${customerToken}`)
      ).status,
    ).toBe(403);

    // Accept offer -> succeeds and converts reservedLoad -> activeLoad
    const acceptRes = await request(app)
      .post(`/api/riders/${nearRider.id}/offers/${dispatchResult.offerId}/accept`)
      .set('Authorization', `Bearer ${nearRider.token}`);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.order_id).toBe(order.id);
    expect(acceptRes.body.data.rider_id).toBe(nearRider.id);

    const afterAccept = await prisma.rider.findUnique({ where: { id: nearRider.id } });
    expect(afterAccept?.activeLoad).toBe(1);
    expect(afterAccept?.reservedLoad).toBe(0);

    // Duplicate accept is idempotent
    const replayAccept = await request(app)
      .post(`/api/riders/${nearRider.id}/offers/${dispatchResult.offerId}/accept`)
      .set('Authorization', `Bearer ${nearRider.token}`);
    expect(replayAccept.status).toBe(200);
    expect(replayAccept.body.data.idempotent_replay).toBe(true);
    expect((await prisma.rider.findUnique({ where: { id: nearRider.id } }))?.activeLoad).toBe(1);

    // Timeout job running AFTER acceptance is a safe no-op
    const lateTimeout = await processOfferTimeout(scheduledTimeouts[0], {
      now: new Date(Date.now() + 60_000),
    });
    expect(lateTimeout.status).toBe('skipped');
    expect((await prisma.rider.findUnique({ where: { id: nearRider.id } }))?.activeLoad).toBe(1);
    expect((await prisma.rider.findUnique({ where: { id: nearRider.id } }))?.reservedLoad).toBe(0);

    // Cleanup geos so later tests control their exact candidate pools
    await removeRiderGeoLocations(redis, [nearRider.id, midRider.id, farRider.id, offlineRider.id, fullRider.id]);
  });

  it('expires offer after 30s, releases capacity exactly once on duplicate timeouts, redispatches to next rider, and stops when no riders remain', async () => {
    const r1 = await registerRider('exp1', 1);
    const r2 = await registerRider('exp2', 1);
    await placeRiderOnline(r1.id, NEAR_POS);
    await placeRiderOnline(r2.id, MID_POS);

    const order = await createReadyOrder('expiry-chain');
    const baseTime = new Date();
    const redispatchSpy = vi.fn(async () => undefined);

    // 1st dispatch -> offers to r1
    const first = await processOrderDispatch(
      {
        orderId: order.id,
        restaurantId,
        pickupLatitude: PICKUP.latitude,
        pickupLongitude: PICKUP.longitude,
      },
      {
        redis,
        dispatchRadiusKm: 5,
        offerTimeoutSeconds: 30,
        riderOfflineSeconds: 60,
        now: baseTime,
      },
    );
    expect(first.status).toBe('offered');
    if (first.status !== 'offered') return;
    expect(first.riderId).toBe(r1.id);

    // Before 30s -> timeout job does nothing
    const early = await processOfferTimeout(
      { offerId: first.offerId, orderId: order.id, riderId: r1.id },
      { now: new Date(baseTime.getTime() + 10_000), scheduleRedispatch: redispatchSpy },
    );
    expect(early.status).toBe('not_expired');
    expect((await prisma.rider.findUnique({ where: { id: r1.id } }))?.reservedLoad).toBe(1);

    // After 30s -> duplicate timeout jobs expire offer & release capacity EXACTLY ONCE
    const expiredAt = new Date(baseTime.getTime() + 31_000);
    const timeoutResults = await Promise.all([
      processOfferTimeout(
        { offerId: first.offerId, orderId: order.id, riderId: r1.id },
        { now: expiredAt, scheduleRedispatch: redispatchSpy },
      ),
      processOfferTimeout(
        { offerId: first.offerId, orderId: order.id, riderId: r1.id },
        { now: expiredAt, scheduleRedispatch: redispatchSpy },
      ),
    ]);
    expect(timeoutResults.filter((r) => r.status === 'expired')).toHaveLength(1);
    expect(redispatchSpy).toHaveBeenCalledTimes(1);
    expect((await prisma.rider.findUnique({ where: { id: r1.id } }))?.reservedLoad).toBe(0);

    // Accepting expired offer fails with 409 OFFER_EXPIRED
    const acceptExpired = await request(app)
      .post(`/api/riders/${r1.id}/offers/${first.offerId}/accept`)
      .set('Authorization', `Bearer ${r1.token}`);
    expect(acceptExpired.status).toBe(409);
    expect(acceptExpired.body.error.code).toBe('OFFER_EXPIRED');

    // 2nd dispatch -> skips r1 (already offered), offers to r2
    const second = await processOrderDispatch(
      {
        orderId: order.id,
        restaurantId,
        pickupLatitude: PICKUP.latitude,
        pickupLongitude: PICKUP.longitude,
      },
      {
        redis,
        dispatchRadiusKm: 5,
        offerTimeoutSeconds: 30,
        riderOfflineSeconds: 60,
        now: expiredAt,
      },
    );
    expect(second.status).toBe('offered');
    if (second.status !== 'offered') return;
    expect(second.riderId).toBe(r2.id);

    // Recovery sweep expires r2's overdue offer
    const sweep = await runOverdueOffersSweep({
      now: new Date(expiredAt.getTime() + 31_000),
    });
    expect(sweep.expired).toBeGreaterThanOrEqual(1);
    expect((await prisma.rider.findUnique({ where: { id: r2.id } }))?.reservedLoad).toBe(0);

    // 3rd dispatch -> no eligible riders left -> AWAITING_DISPATCH (no infinite loop)
    const third = await processOrderDispatch(
      {
        orderId: order.id,
        restaurantId,
        pickupLatitude: PICKUP.latitude,
        pickupLongitude: PICKUP.longitude,
      },
      {
        redis,
        dispatchRadiusKm: 5,
        offerTimeoutSeconds: 30,
        riderOfflineSeconds: 60,
        now: new Date(expiredAt.getTime() + 31_000),
      },
    );
    expect(third.status).toBe('no_riders');
    const finalOrder = await prisma.order.findUnique({ where: { id: order.id } });
    expect(finalOrder?.status).toBe('AWAITING_DISPATCH');

    await removeRiderGeoLocations(redis, [r1.id, r2.id]);
  });

  it('rejects accepting offers for cancelled orders and releases reservation', async () => {
    const r = await registerRider('cancel-case', 1);
    await placeRiderOnline(r.id, NEAR_POS);
    const order = await createReadyOrder('cancelled-order');

    const offer = await prisma.dispatchOffer.create({
      data: {
        orderId: order.id,
        riderId: r.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 30_000),
      },
    });
    await prisma.rider.update({ where: { id: r.id }, data: { reservedLoad: 1 } });

    // Cancel order via real API (restaurant owner)
    const cancelRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'CANCELLED' });
    expect(cancelRes.status).toBe(200);

    // Reservation was released when cancelled
    expect((await prisma.rider.findUnique({ where: { id: r.id } }))?.reservedLoad).toBe(0);

    const acceptRes = await request(app)
      .post(`/api/riders/${r.id}/offers/${offer.id}/accept`)
      .set('Authorization', `Bearer ${r.token}`);
    expect(acceptRes.status).toBe(409);

    await removeRiderGeoLocations(redis, [r.id]);
  });
});

describe('Phase 5 — Concurrency & capacity invariants', () => {
  it('prevents two riders from accepting the same order simultaneously', async () => {
    const r1 = await registerRider('race-a', 2);
    const r2 = await registerRider('race-b', 2);
    await placeRiderOnline(r1.id, NEAR_POS);
    await placeRiderOnline(r2.id, NEAR_POS);

    const order = await createReadyOrder('same-order-race');

    // Create two offers with one marked ACCEPTED-eligible by inserting directly with
    // temporarily dropped constraint simulation? Partial unique index blocks two PENDING offers
    // for the same order! Instead, prove:
    //  (a) DB blocks a second concurrent PENDING offer for the same order
    //  (b) Two concurrent accept attempts on the SAME order via rival rider fail with 403/409
    //  (c) Two concurrent dispatch workers produce at most 1 PENDING offer and 1 Assignment.
    const results = await Promise.all([
      processOrderDispatch(
        {
          orderId: order.id,
          restaurantId,
          pickupLatitude: PICKUP.latitude,
          pickupLongitude: PICKUP.longitude,
        },
        { redis, dispatchRadiusKm: 5, offerTimeoutSeconds: 30, riderOfflineSeconds: 60 },
      ),
      processOrderDispatch(
        {
          orderId: order.id,
          restaurantId,
          pickupLatitude: PICKUP.latitude,
          pickupLongitude: PICKUP.longitude,
        },
        { redis, dispatchRadiusKm: 5, offerTimeoutSeconds: 30, riderOfflineSeconds: 60 },
      ),
    ]);

    const createdOffers = results.filter((r) => r.status === 'offered');
    expect(createdOffers).toHaveLength(1);
    const winningOffer = createdOffers[0];
    if (winningOffer.status !== 'offered') return;

    const otherRider = winningOffer.riderId === r1.id ? r2 : r1;
    const ownerRider = winningOffer.riderId === r1.id ? r1 : r2;

    // Concurrent accept by owner AND another rider on the same offer
    const [ownerRes, otherRes] = await Promise.all([
      request(app)
        .post(`/api/riders/${ownerRider.id}/offers/${winningOffer.offerId}/accept`)
        .set('Authorization', `Bearer ${ownerRider.token}`),
      request(app)
        .post(`/api/riders/${otherRider.id}/offers/${winningOffer.offerId}/accept`)
        .set('Authorization', `Bearer ${otherRider.token}`),
    ]);

    expect(ownerRes.status).toBe(200);
    expect(otherRes.status).toBe(403);

    const assignmentCount = await prisma.assignment.count({ where: { orderId: order.id } });
    expect(assignmentCount).toBe(1);

    await removeRiderGeoLocations(redis, [r1.id, r2.id]);
  });

  it('never exceeds rider capacity when one rider accepts multiple offers concurrently', async () => {
    const rider = await registerRider('cap-race', 1); // capacity = 1
    await placeRiderOnline(rider.id, NEAR_POS);

    const order1 = await createReadyOrder('cap-order-1');
    const order2 = await createReadyOrder('cap-order-2');

    // Simulate two pending offers existing for a capacity=1 rider (worst-case race)
    const offer1 = await prisma.dispatchOffer.create({
      data: {
        orderId: order1.id,
        riderId: rider.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 30_000),
      },
    });
    const offer2 = await prisma.dispatchOffer.create({
      data: {
        orderId: order2.id,
        riderId: rider.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 30_000),
      },
    });
    await prisma.rider.update({ where: { id: rider.id }, data: { reservedLoad: 1 } });

    const [res1, res2] = await Promise.all([
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer1.id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer2.id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const dbRider = await prisma.rider.findUnique({ where: { id: rider.id } });
    expect(dbRider?.activeLoad).toBe(1);
    expect(dbRider?.reservedLoad).toBe(0);
    expect((dbRider?.activeLoad ?? 0) + (dbRider?.reservedLoad ?? 0)).toBeLessThanOrEqual(
      dbRider?.capacity ?? 0,
    );

    const totalAssignments = await prisma.assignment.count({
      where: { orderId: { in: [order1.id, order2.id] } },
    });
    expect(totalAssignments).toBe(1);

    await removeRiderGeoLocations(redis, [rider.id]);
  });

  it('handles no eligible riders cleanly by marking order AWAITING_DISPATCH', async () => {
    const order = await prisma.order.create({
      data: {
        customerId,
        restaurantId,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        total: 250,
        pickupLatitude: 12.9716, // Bangalore — far from any Vijayawada test riders
        pickupLongitude: 77.5946,
        deliveryLatitude: 12.98,
        deliveryLongitude: 77.6,
        items: {
          create: [{ name: 'Dish no-riders', quantity: 1, unitPrice: 250 }],
        },
      },
    });
    allOrderIds.push(order.id);

    const result = await processOrderDispatch(
      {
        orderId: order.id,
        restaurantId,
        pickupLatitude: 12.9716,
        pickupLongitude: 77.5946,
      },
      { redis, dispatchRadiusKm: 5, offerTimeoutSeconds: 30, riderOfflineSeconds: 60 },
    );

    expect(result.status).toBe('no_riders');
    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated?.status).toBe('AWAITING_DISPATCH');
  });
});
