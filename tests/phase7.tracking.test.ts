import 'dotenv/config';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  disconnectRedisClient,
  getRedisClient,
  prisma,
  REDIS_KEYS,
  removeRiderGeoLocations,
  setRiderGeoLocation,
  TrackingEventPayload,
} from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import {
  closeAllTrackingStreams,
  getActiveTrackingStreamCount,
} from '../apps/api/src/controllers/tracking.controller';
import { defaultTrackingBus, RedisTrackingBus } from '../apps/api/src/events/tracking.bus';
import { setDispatchPublisher } from '../apps/api/src/queues/dispatch.publisher';
import { buildOrderTrackingPayload } from '../apps/api/src/services/tracking.service';
import { hashPassword } from '../apps/api/src/utils/password';

const TEST_DOMAIN = '@phase7-test.tomato.local';
const runId = Date.now().toString(36);
const testPassword = 'StrongPassword123!';

const app = createApp();
const redis = getRedisClient();

let server: http.Server;
let baseUrl = '';

let customer1Token = '';
let customer1Id = '';
let customer2Token = '';
let restaurant1Token = '';
let restaurant1Id = '';
let restaurant2Token = '';
let rider1Token = '';
let rider1Id = '';
let rider2Token = '';
let adminToken = '';
let menuItemId = '';

const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];

interface ParsedSseEvent {
  id: string;
  event: string;
  data: TrackingEventPayload;
}

class SseTestClient {
  public readonly events: ParsedSseEvent[] = [];
  public responseHeaders: http.IncomingHttpHeaders = {};
  public statusCode = 0;
  private readonly req: http.ClientRequest;
  private readonly waiters: Array<() => void> = [];
  private buffer = '';

  constructor(url: string, headers: Record<string, string>) {
    this.req = http.request(url, { method: 'GET', headers });
    this.req.on('response', (res) => {
      this.statusCode = res.statusCode ?? 0;
      this.responseHeaders = res.headers;
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        this.buffer += chunk;
        this.flushFrames();
      });
    });
    this.req.on('error', () => {
      // Aborted by test cleanup
    });
    this.req.end();
  }

  private flushFrames(): void {
    const blocks = this.buffer.split('\n\n');
    this.buffer = blocks.pop() ?? '';

    for (const block of blocks) {
      const lines = block.split('\n').filter((line) => line.length > 0 && !line.startsWith(':'));
      if (lines.length === 0) continue;

      let id = '';
      let event = 'message';
      const dataLines: string[] = [];

      for (const line of lines) {
        if (line.startsWith('id:')) {
          id = line.slice(3).trim();
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }

      if (dataLines.length > 0) {
        this.events.push({
          id,
          event,
          data: JSON.parse(dataLines.join('\n')) as TrackingEventPayload,
        });
        const pending = this.waiters.splice(0);
        for (const resolve of pending) resolve();
      }
    }
  }

  async waitForCount(expectedCount: number, timeoutMs = 4000): Promise<ParsedSseEvent[]> {
    const deadline = Date.now() + timeoutMs;
    while (this.events.length < expectedCount) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${expectedCount} SSE events (got ${this.events.length}: ${this.events
            .map((e) => e.event)
            .join(', ')})`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.events;
  }

  close(): void {
    this.req.destroy();
  }
}

async function waitForCondition(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function createOrderForTest() {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customer1Token}`)
    .send({
      restaurantId: restaurant1Id,
      deliveryLatitude: 16.525,
      deliveryLongitude: 80.665,
      items: [{ menuItemId, quantity: 1 }],
    });
  expect(res.status).toBe(201);
  createdOrderIds.push(res.body.id);
  return res.body.id as string;
}

async function cleanupTestData() {
  await closeAllTrackingStreams();

  if (createdRiderIds.length > 0) {
    await removeRiderGeoLocations(redis, createdRiderIds);
    await prisma.riderLocation.deleteMany({ where: { riderId: { in: createdRiderIds } } });
  }
  if (createdOrderIds.length > 0) {
    await redis.del(...createdOrderIds.map((id) => REDIS_KEYS.orderTrackingSeq(id)));
    await prisma.paymentEvent.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.assignment.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.dispatchOffer.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.idempotencyRecord.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
  }

  const users = await prisma.user.findMany({
    where: { email: { endsWith: TEST_DOMAIN } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);
  if (userIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }
}

beforeAll(async () => {
  // Prevent BullMQ redis connections from spawning during Phase 7 READY transitions
  setDispatchPublisher({ enqueueOrderDispatch: vi.fn(async () => undefined) });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const c1 = await request(app).post('/api/auth/register').send({
    name: 'Track Customer 1',
    email: `c1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customer1Token = c1.body.data.token;
  customer1Id = c1.body.data.user.profile.customerId;

  const c2 = await request(app).post('/api/auth/register').send({
    name: 'Track Customer 2',
    email: `c2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customer2Token = c2.body.data.token;

  const r1 = await request(app).post('/api/auth/register').send({
    name: 'Track Rest 1',
    email: `r1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Live Kitchen',
    latitude: 16.5062,
    longitude: 80.648,
  });
  restaurant1Token = r1.body.data.token;
  restaurant1Id = r1.body.data.user.profile.restaurantId;

  const r2 = await request(app).post('/api/auth/register').send({
    name: 'Track Rest 2',
    email: `r2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Other Kitchen',
    latitude: 16.51,
    longitude: 80.65,
  });
  restaurant2Token = r2.body.data.token;

  const d1 = await request(app).post('/api/auth/register').send({
    name: 'Track Rider 1',
    email: `d1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RIDER',
    capacity: 2,
  });
  rider1Token = d1.body.data.token;
  rider1Id = d1.body.data.user.profile.riderId;
  createdRiderIds.push(rider1Id);

  const d2 = await request(app).post('/api/auth/register').send({
    name: 'Track Rider 2',
    email: `d2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RIDER',
    capacity: 2,
  });
  rider2Token = d2.body.data.token;
  createdRiderIds.push(d2.body.data.user.profile.riderId);

  const adminEmail = `admin.${runId}${TEST_DOMAIN}`;
  await prisma.user.create({
    data: {
      name: 'Track Admin',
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

  const item = await prisma.menuItem.create({
    data: {
      restaurantId: restaurant1Id,
      name: 'Live Noodles',
      price: '180.00',
      isAvailable: true,
    },
  });
  menuItemId = item.id;

  expect(customer1Id).toBeTruthy();
});

afterAll(async () => {
  await cleanupTestData();
  await defaultTrackingBus.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await disconnectRedisClient();
  await prisma.$disconnect();
});

describe('Phase 7 — SSE auth, ownership & validation', () => {
  it('enforces JWT auth, UUID validation, 404, and strict ownership rules before opening SSE', async () => {
    const orderId = await createOrderForTest();

    // Missing JWT
    expect((await request(app).get(`/api/orders/${orderId}/track`)).status).toBe(401);

    // Invalid UUID
    expect(
      (
        await request(app)
          .get('/api/orders/not-a-uuid/track')
          .set('Authorization', `Bearer ${customer1Token}`)
      ).status,
    ).toBe(400);

    // Unknown order
    expect(
      (
        await request(app)
          .get('/api/orders/00000000-0000-4000-8000-000000000000/track')
          .set('Authorization', `Bearer ${customer1Token}`)
      ).status,
    ).toBe(404);

    // Forbidden: other customer, other restaurant, unassigned rider
    for (const token of [customer2Token, restaurant2Token, rider1Token, rider2Token]) {
      const res = await request(app)
        .get(`/api/orders/${orderId}/track`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }

    // Allowed: owning customer, owning restaurant, admin
    for (const token of [customer1Token, restaurant1Token, adminToken]) {
      const client = new SseTestClient(`${baseUrl}/api/orders/${orderId}/track`, {
        Authorization: `Bearer ${token}`,
      });
      await client.waitForCount(1);
      expect(client.statusCode).toBe(200);
      expect(client.responseHeaders['content-type']).toContain('text/event-stream');
      expect(client.responseHeaders['cache-control']).toBe('no-cache, no-transform');
      expect(client.responseHeaders['x-accel-buffering']).toBe('no');
      client.close();
    }

    await waitForCondition(() => defaultTrackingBus.getListenerCount(orderId) === 0);
  });
});

describe('Phase 7 — Real-time SSE events, Redis Pub/Sub, ETA & reconnect', () => {
  it('delivers initial snapshot, assignment, location (with ETA), status, completed events, and enforces multiple subscribers + cleanup', async () => {
    const orderId = await createOrderForTest();

    // Open two concurrent subscribers (customer + restaurant) to verify fan-out & single Redis channel sub
    const customerClient = new SseTestClient(`${baseUrl}/api/orders/${orderId}/track`, {
      Authorization: `Bearer ${customer1Token}`,
    });
    const restaurantClient = new SseTestClient(`${baseUrl}/api/orders/${orderId}/track`, {
      Authorization: `Bearer ${restaurant1Token}`,
    });

    await Promise.all([customerClient.waitForCount(1), restaurantClient.waitForCount(1)]);

    // Single shared channel subscription with 2 listeners
    expect(defaultTrackingBus.getListenerCount(orderId)).toBe(2);

    // 1. Initial snapshot has no sensitive fields and null ETA while unassigned
    const snapshot = customerClient.events[0];
    expect(snapshot.event).toBe('order.status');
    expect(snapshot.data.order_id).toBe(orderId);
    expect(snapshot.data.status).toBe('PLACED');
    expect(snapshot.data.snapshot).toBe(true);
    expect(snapshot.data.distance_km).toBeNull();
    expect(snapshot.data.eta_minutes).toBeNull();
    const rawJson = JSON.stringify(snapshot.data);
    expect(rawJson).not.toContain('passwordHash');
    expect(rawJson).not.toContain('email');
    expect(rawJson).not.toContain('token');

    // 2. Illegal status transition must NOT publish any event (PLACED -> READY skips ACCEPTED)
    const illegalRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'READY' });
    expect(illegalRes.status).toBe(409);
    await new Promise((r) => setTimeout(r, 120));
    expect(customerClient.events).toHaveLength(1);

    // 3. Payment succeeds, restaurant transitions PLACED -> ACCEPTED -> READY
    await prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: 'SUCCEEDED' },
    });

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'ACCEPTED' });
    await customerClient.waitForCount(2);
    expect(customerClient.events[1].event).toBe('order.status');
    expect(customerClient.events[1].data.status).toBe('ACCEPTED');

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'READY' });
    await customerClient.waitForCount(3);
    expect(customerClient.events[2].event).toBe('order.status');
    expect(customerClient.events[2].data.status).toBe('READY');

    // 4. Rider accepts offer -> publishes rider.assignment
    const offer = await prisma.dispatchOffer.create({
      data: {
        orderId,
        riderId: rider1Id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 30_000),
      },
    });
    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: true, reservedLoad: 1, activeLoad: 0 },
    });

    const acceptRes = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${offer.id}/accept`)
      .set('Authorization', `Bearer ${rider1Token}`);
    expect(acceptRes.status).toBe(200);

    await customerClient.waitForCount(4);
    expect(customerClient.events[3].event).toBe('rider.assignment');
    expect(customerClient.events[3].data.assignment.rider_id).toBe(rider1Id);

    // 5. Rider updates location -> publishes rider.location with pickup ETA
    const locRes1 = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ latitude: 16.512, longitude: 80.652 });
    expect(locRes1.status).toBe(200);

    await customerClient.waitForCount(5);
    const locEventPickup = customerClient.events[4];
    expect(locEventPickup.event).toBe('rider.location');
    expect(locEventPickup.data.rider?.id).toBe(rider1Id);
    expect(locEventPickup.data.rider?.is_stale).toBe(false);
    expect(locEventPickup.data.eta_target).toBe('pickup');
    expect(locEventPickup.data.eta_note).toBe('straight-line estimate');
    expect(locEventPickup.data.distance_km).toBeGreaterThan(0);
    expect(locEventPickup.data.eta_minutes).toBeGreaterThanOrEqual(1);

    // 6. Rider marks PICKED_UP -> ETA target switches to delivery
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ status: 'PICKED_UP' });
    await customerClient.waitForCount(6);
    expect(customerClient.events[5].event).toBe('order.status');
    expect(customerClient.events[5].data.status).toBe('PICKED_UP');
    expect(customerClient.events[5].data.eta_target).toBe('delivery');

    // 7. Rider marks DELIVERED -> emits order.status AND order.completed, then cleans up
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ status: 'DELIVERED' });

    await Promise.all([customerClient.waitForCount(8), restaurantClient.waitForCount(8)]);
    expect(customerClient.events[6].event).toBe('order.status');
    expect(customerClient.events[7].event).toBe('order.completed');
    expect(customerClient.events[7].data.status).toBe('DELIVERED');
    expect(customerClient.events[7].data.eta_minutes).toBeNull();

    // Verify monotonically increasing unique event IDs
    const ids = customerClient.events.map((e) => Number(e.id));
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i]).toBeGreaterThan(ids[i - 1]);
    }

    // Both subscribers received every single event
    expect(restaurantClient.events.map((e) => e.event)).toEqual(
      customerClient.events.map((e) => e.event),
    );

    customerClient.close();
    restaurantClient.close();

    // Cleanup removes listeners, Redis subscriptions, and active stream count
    await waitForCondition(
      () =>
        defaultTrackingBus.getListenerCount(orderId) === 0 &&
        getActiveTrackingStreamCount() === 0,
    );
  });

  it('sends a fresh authoritative snapshot on Last-Event-ID reconnect', async () => {
    const orderId = await createOrderForTest();

    const reconnectClient = new SseTestClient(`${baseUrl}/api/orders/${orderId}/track`, {
      Authorization: `Bearer ${customer1Token}`,
      'Last-Event-ID': '42',
    });

    await reconnectClient.waitForCount(1);
    const snap = reconnectClient.events[0];
    expect(snap.event).toBe('order.status');
    expect(snap.data.snapshot).toBe(true);
    expect(snap.data.reconnected_from_event_id).toBe('42');
    expect(Number(snap.id)).toBeGreaterThan(0);

    reconnectClient.close();
    await waitForCondition(() => defaultTrackingBus.getListenerCount(orderId) === 0);
  });

  it('handles missing and stale rider locations safely without inventing ETAs', async () => {
    const orderId = await createOrderForTest();

    // Assign rider with NO location history
    await prisma.order.update({
      where: { id: orderId },
      data: {
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: rider1Id,
      },
    });
    await removeRiderGeoLocations(redis, [rider1Id]);
    await prisma.riderLocation.deleteMany({ where: { riderId: rider1Id } });
    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: true, lastLocationAt: null },
    });

    const missingPayload = await buildOrderTrackingPayload(orderId, { snapshot: true });
    expect(missingPayload?.rider).toBeNull();
    expect(missingPayload?.distance_km).toBeNull();
    expect(missingPayload?.eta_minutes).toBeNull();

    // Add stale location (120s old > 60s offline threshold)
    const staleDate = new Date(Date.now() - 120_000);
    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: false, lastLocationAt: staleDate },
    });
    await setRiderGeoLocation(redis, {
      riderId: rider1Id,
      latitude: 16.512,
      longitude: 80.652,
      recordedAtMs: staleDate.getTime(),
      ttlSeconds: 300,
    });

    const stalePayload = await buildOrderTrackingPayload(orderId, { snapshot: true });
    expect(stalePayload?.rider?.is_stale).toBe(true);
    expect(stalePayload?.distance_km).toBeNull();
    expect(stalePayload?.eta_minutes).toBeNull();
  });

  it('handles Redis subscriber errors gracefully without crashing', async () => {
    const errors: unknown[] = [];
    const testBus = new RedisTrackingBus({
      onError: (err) => errors.push(err),
    });

    // Trigger subscriber subscribe/unsubscribe safely and simulate an error event
    const unsub = await testBus.subscribe('test-error-order', () => undefined);
    // Access internal subscriber emitter check safely by casting for unit fault injection
    const subClient = (testBus as unknown as { subscriber: { emit: (ev: string, e: Error) => void } })
      .subscriber;
    subClient.emit('error', new Error('Simulated Redis disconnect'));

    expect(errors).toHaveLength(1);
    await unsub();
    await testBus.close();
  });
});
