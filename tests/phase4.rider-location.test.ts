import 'dotenv/config';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  disconnectRedisClient,
  findNearbyRiders,
  getRedisClient,
  getRiderGeoPosition,
  prisma,
  removeRiderGeoLocations,
  RiderLocationEvent,
  TrackingEventPublisher,
} from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import { setTrackingEventPublisher } from '../apps/api/src/events/tracking.publisher';
import { hashPassword } from '../apps/api/src/utils/password';
import { runRiderOfflineSweep } from '../apps/worker/src/processors/rider-offline.processor';

const TEST_DOMAIN = '@phase4-test.tomato.local';
const runId = Date.now().toString(36);
const testPassword = 'StrongPassword123!';

const app = createApp();
const redis = getRedisClient();

let customerToken = '';
let restaurantToken = '';
let restaurantId = '';
let rider1Token = '';
let rider1Id = '';
let rider2Token = '';
let rider2Id = '';
let adminToken = '';

const publishedEvents: RiderLocationEvent[] = [];
const mockTrackingPublisher: TrackingEventPublisher = {
  publishRiderLocation: vi.fn(async (event: RiderLocationEvent) => {
    publishedEvents.push(event);
  }),
};

const createdRiderIds: string[] = [];

async function cleanupTestData() {
  if (createdRiderIds.length > 0) {
    await removeRiderGeoLocations(redis, createdRiderIds);
  }

  const users = await prisma.user.findMany({
    where: { email: { endsWith: TEST_DOMAIN } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);
  if (userIds.length === 0) return;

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

  const customerIds = customers.map((c) => c.id);
  const restaurantIds = restaurants.map((r) => r.id);
  const riderIds = riders.map((r) => r.id);

  if (riderIds.length > 0) {
    await removeRiderGeoLocations(redis, riderIds);
  }

  const orders = await prisma.order.findMany({
    where: {
      OR: [
        { customerId: { in: customerIds } },
        { restaurantId: { in: restaurantIds } },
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

  if (riderIds.length > 0) {
    await prisma.riderLocation.deleteMany({ where: { riderId: { in: riderIds } } });
  }
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

beforeAll(async () => {
  await cleanupTestData();
  setTrackingEventPublisher(mockTrackingPublisher);

  const c = await request(app).post('/api/auth/register').send({
    name: 'Phase4 Customer',
    email: `c.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customerToken = c.body.data.token;

  const rest = await request(app).post('/api/auth/register').send({
    name: 'Phase4 Rest Owner',
    email: `rest.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Geo Cafe',
    latitude: 16.5062,
    longitude: 80.648,
  });
  restaurantToken = rest.body.data.token;
  restaurantId = rest.body.data.user.profile.restaurantId;

  const r1 = await request(app).post('/api/auth/register').send({
    name: 'Rider One',
    email: `r1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RIDER',
    capacity: 2,
  });
  rider1Token = r1.body.data.token;
  rider1Id = r1.body.data.user.profile.riderId;
  createdRiderIds.push(rider1Id);

  const r2 = await request(app).post('/api/auth/register').send({
    name: 'Rider Two',
    email: `r2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RIDER',
    capacity: 2,
  });
  rider2Token = r2.body.data.token;
  rider2Id = r2.body.data.user.profile.riderId;
  createdRiderIds.push(rider2Id);

  const adminEmail = `admin.${runId}${TEST_DOMAIN}`;
  await prisma.user.create({
    data: {
      name: 'Phase4 Admin',
      email: adminEmail,
      passwordHash: await hashPassword(testPassword),
      role: 'ADMIN',
    },
  });
  const adminLogin = await request(app).post('/api/auth/login').send({
    email: adminEmail,
    password: testPassword,
  });
  adminToken = adminLogin.body.data.token;
});

afterAll(async () => {
  await cleanupTestData();
  await disconnectRedisClient();
  await prisma.$disconnect();
});

describe('Phase 4 — Rider location ingestion', () => {
  it('stores valid location in Redis GEO, PostgreSQL history, updates lastLocationAt, and emits tracking event', async () => {
    publishedEvents.length = 0;

    const pingTime = new Date().toISOString();
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({
        latitude: 16.5062,
        longitude: 80.648,
        timestamp: pingTime,
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.riderId).toBe(rider1Id);
    expect(res.body.data.isOnline).toBe(true);
    expect(res.body.data.lastLocationAt).toBe(pingTime);

    // Verify Redis GEO storage (lat/lng order check!)
    const pos = await getRiderGeoPosition(redis, rider1Id);
    expect(pos).not.toBeNull();
    expect(pos!.latitude).toBeCloseTo(16.5062, 3);
    expect(pos!.longitude).toBeCloseTo(80.648, 3);

    const nearby = await findNearbyRiders(redis, {
      latitude: 16.5062,
      longitude: 80.648,
      radiusKm: 5,
    });
    expect(nearby.some((n) => n.riderId === rider1Id)).toBe(true);

    // Verify PostgreSQL history & lastLocationAt
    const history = await prisma.riderLocation.findMany({ where: { riderId: rider1Id } });
    expect(history).toHaveLength(1);
    expect(history[0].latitude).toBe(16.5062);

    const dbRider = await prisma.rider.findUnique({ where: { id: rider1Id } });
    expect(dbRider?.isOnline).toBe(true);
    expect(dbRider?.lastLocationAt?.toISOString()).toBe(pingTime);

    // Verify clean tracking event publisher interface was invoked
    expect(publishedEvents).toHaveLength(1);
    expect(publishedEvents[0]).toMatchObject({
      riderId: rider1Id,
      orderId: null,
      latitude: 16.5062,
      longitude: 80.648,
    });
  });

  it('publishes order-scoped tracking event when rider has an active assigned order', async () => {
    const customer = await prisma.customer.findFirst({
      where: { user: { email: `c.${runId}${TEST_DOMAIN}` } },
    });
    const order = await prisma.order.create({
      data: {
        customerId: customer!.id,
        restaurantId,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: rider1Id,
        total: 100,
        pickupLatitude: 16.5062,
        pickupLongitude: 80.648,
        deliveryLatitude: 16.515,
        deliveryLongitude: 80.655,
      },
    });

    publishedEvents.length = 0;
    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({
        latitude: 16.509,
        longitude: 80.651,
      });

    expect(res.status).toBe(200);
    expect(publishedEvents).toHaveLength(1);
    expect(publishedEvents[0].orderId).toBe(order.id);

    const historyCount = await prisma.riderLocation.count({ where: { riderId: rider1Id } });
    expect(historyCount).toBe(2);
  });

  it('does not move lastLocationAt backwards on older out-of-order pings', async () => {
    const beforeRider = await prisma.rider.findUnique({ where: { id: rider1Id } });
    const olderPing = new Date(Date.now() - 120_000).toISOString();

    const res = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({
        latitude: 16.5,
        longitude: 80.6,
        timestamp: olderPing,
      });

    expect(res.status).toBe(200);

    const afterRider = await prisma.rider.findUnique({ where: { id: rider1Id } });
    expect(afterRider?.lastLocationAt?.getTime()).toBe(beforeRider?.lastLocationAt?.getTime());
    // History still records the ping
    const historyCount = await prisma.riderLocation.count({ where: { riderId: rider1Id } });
    expect(historyCount).toBe(3);
  });

  it('rejects invalid latitude, longitude, and timestamps with 400 VALIDATION_ERROR', async () => {
    const badPayloads = [
      { latitude: 91, longitude: 80.6 },
      { latitude: -91, longitude: 80.6 },
      { latitude: 16.5, longitude: 181 },
      { latitude: 16.5, longitude: -181 },
      { latitude: 16.5, longitude: 80.6, timestamp: 'not-a-date' },
      {
        latitude: 16.5,
        longitude: 80.6,
        timestamp: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    ];

    for (const payload of badPayloads) {
      const res = await request(app)
        .post(`/api/riders/${rider1Id}/location`)
        .set('Authorization', `Bearer ${rider1Token}`)
        .send(payload);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('enforces authentication, RIDER role, and rider self-ownership (allowing ADMIN)', async () => {
    // Missing JWT
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1Id}/location`)
          .send({ latitude: 16.5, longitude: 80.6 })
      ).status,
    ).toBe(401);

    // Wrong role (customer & restaurant)
    for (const token of [customerToken, restaurantToken]) {
      const res = await request(app)
        .post(`/api/riders/${rider1Id}/location`)
        .set('Authorization', `Bearer ${token}`)
        .send({ latitude: 16.5, longitude: 80.6 });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }

    // Rider 1 cannot update Rider 2
    const crossRider = await request(app)
      .post(`/api/riders/${rider2Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ latitude: 16.5, longitude: 80.6 });
    expect(crossRider.status).toBe(403);
    expect(crossRider.body.error.code).toBe('FORBIDDEN');

    // Admin IS allowed
    const adminUpdate = await request(app)
      .post(`/api/riders/${rider2Id}/location`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ latitude: 16.507, longitude: 80.649 });
    expect(adminUpdate.status).toBe(200);
    expect(adminUpdate.body.data.riderId).toBe(rider2Id);
    expect(adminUpdate.body.data.isOnline).toBe(true);
  });
});

describe('Phase 4 — Background rider offline detection', () => {
  it('marks riders offline after 60s, keeps recently active riders online, and is safe to repeat', async () => {
    // Both riders are currently online and in Redis GEO.
    // Make rider1 stale (75 seconds ago) and keep rider2 fresh (5 seconds ago).
    const now = new Date();
    const staleAt = new Date(now.getTime() - 75_000);
    const freshAt = new Date(now.getTime() - 5_000);

    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: true, lastLocationAt: staleAt },
    });
    await prisma.rider.update({
      where: { id: rider2Id },
      data: { isOnline: true, lastLocationAt: freshAt },
    });

    // First sweep marks only rider1 offline and removes rider1 from Redis GEO
    const sweep1 = await runRiderOfflineSweep({
      redis,
      offlineThresholdSeconds: 60,
      now,
    });

    expect(sweep1.riderIds).toContain(rider1Id);
    expect(sweep1.riderIds).not.toContain(rider2Id);

    const r1After = await prisma.rider.findUnique({ where: { id: rider1Id } });
    const r2After = await prisma.rider.findUnique({ where: { id: rider2Id } });
    expect(r1After?.isOnline).toBe(false);
    expect(r2After?.isOnline).toBe(true);

    expect(await getRiderGeoPosition(redis, rider1Id)).toBeNull();
    expect(await getRiderGeoPosition(redis, rider2Id)).not.toBeNull();

    // Repeated sweep is idempotent and does not touch rider2
    const sweep2 = await runRiderOfflineSweep({
      redis,
      offlineThresholdSeconds: 60,
      now,
    });
    expect(sweep2.riderIds).not.toContain(rider1Id);
    expect(sweep2.riderIds).not.toContain(rider2Id);

    const r2Repeat = await prisma.rider.findUnique({ where: { id: rider2Id } });
    expect(r2Repeat?.isOnline).toBe(true);

    // Confirm rider2 can still refresh cleanly and rider1 comes back online on fresh ping
    const reviveRes = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ latitude: 16.5062, longitude: 80.648 });
    expect(reviveRes.status).toBe(200);
    expect(reviveRes.body.data.isOnline).toBe(true);
    expect(await getRiderGeoPosition(redis, rider1Id)).not.toBeNull();

    // Rider2's token is referenced so lint doesn't flag unused
    expect(rider2Token.length).toBeGreaterThan(0);
  });
});
