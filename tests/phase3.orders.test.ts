import 'dotenv/config';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import {
  DispatchEnqueuePayload,
  DispatchPublisher,
  setDispatchPublisher,
} from '../apps/api/src/queues/dispatch.publisher';
import { hashPassword } from '../apps/api/src/utils/password';

const TEST_DOMAIN = '@phase3-test.tomato.local';
const runId = Date.now().toString(36);
const testPassword = 'StrongPassword123!';

const app = createApp();

let customer1Token = '';
let customer1Id = '';
let customer2Token = '';
let restaurant1Token = '';
let restaurant1Id = '';
let restaurant2Token = '';
let restaurant2Id = '';
let rider1Token = '';
let rider1Id = '';
let rider2Token = '';
let adminToken = '';

let menuItem1Id = '';
let menuItem2Id = '';
let unavailableMenuItemId = '';
let otherRestaurantMenuItemId = '';

const enqueuedPayloads: DispatchEnqueuePayload[] = [];
const mockDispatchPublisher: DispatchPublisher = {
  enqueueOrderDispatch: vi.fn(async (payload: DispatchEnqueuePayload) => {
    enqueuedPayloads.push(payload);
  }),
};

async function cleanupTestData() {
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

  const customerIds = customers.map((c) => c.id);
  const restaurantIds = restaurants.map((r) => r.id);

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

  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

beforeAll(async () => {
  await cleanupTestData();
  setDispatchPublisher(mockDispatchPublisher);

  // Register actors through the real auth API
  const c1 = await request(app).post('/api/auth/register').send({
    name: 'Customer One',
    email: `c1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customer1Token = c1.body.data.token;
  customer1Id = c1.body.data.user.profile.customerId;

  const c2 = await request(app).post('/api/auth/register').send({
    name: 'Customer Two',
    email: `c2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customer2Token = c2.body.data.token;

  const r1 = await request(app).post('/api/auth/register').send({
    name: 'Rest One Owner',
    email: `r1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Spice Hub',
    latitude: 16.5062,
    longitude: 80.648,
  });
  restaurant1Token = r1.body.data.token;
  restaurant1Id = r1.body.data.user.profile.restaurantId;

  const r2 = await request(app).post('/api/auth/register').send({
    name: 'Rest Two Owner',
    email: `r2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Pasta Corner',
    latitude: 16.512,
    longitude: 80.655,
  });
  restaurant2Token = r2.body.data.token;
  restaurant2Id = r2.body.data.user.profile.restaurantId;

  const d1 = await request(app).post('/api/auth/register').send({
    name: 'Rider One',
    email: `d1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RIDER',
    capacity: 2,
  });
  rider1Token = d1.body.data.token;
  rider1Id = d1.body.data.user.profile.riderId;

  const d2 = await request(app).post('/api/auth/register').send({
    name: 'Rider Two',
    email: `d2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RIDER',
    capacity: 2,
  });
  rider2Token = d2.body.data.token;

  // Create ADMIN user directly in DB and log in
  const adminEmail = `admin.${runId}${TEST_DOMAIN}`;
  await prisma.user.create({
    data: {
      name: 'Phase3 Admin',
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

  // Seed real menu items in PostgreSQL
  const item1 = await prisma.menuItem.create({
    data: {
      restaurantId: restaurant1Id,
      name: 'Paneer Tikka',
      price: '125.50',
      isAvailable: true,
    },
  });
  const item2 = await prisma.menuItem.create({
    data: {
      restaurantId: restaurant1Id,
      name: 'Garlic Naan',
      price: '49.00',
      isAvailable: true,
    },
  });
  const unavailable = await prisma.menuItem.create({
    data: {
      restaurantId: restaurant1Id,
      name: 'Seasonal Mango Lassi',
      price: '90.00',
      isAvailable: false,
    },
  });
  const otherItem = await prisma.menuItem.create({
    data: {
      restaurantId: restaurant2Id,
      name: 'Penne Arrabiata',
      price: '210.00',
      isAvailable: true,
    },
  });

  menuItem1Id = item1.id;
  menuItem2Id = item2.id;
  unavailableMenuItemId = unavailable.id;
  otherRestaurantMenuItemId = otherItem.id;
});

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

describe('Phase 3 — Order creation & server-side pricing', () => {
  it('creates an order with exact server-side decimal pricing and ignores spoofed client prices/totals', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.515,
        deliveryLongitude: 80.66,
        total: 1, // spoofed — must be ignored
        items: [
          { menuItemId: menuItem1Id, quantity: 2, unitPrice: 1 }, // 2 * 125.50 = 251.00
          { menuItemId: menuItem2Id, quantity: 1, price: 0.01 }, // 1 * 49.00 = 49.00
        ],
      });

    expect(res.status).toBe(201);
    expect(typeof res.body.id).toBe('string');
    expect(res.body.status).toBe('PLACED');
    expect(res.body.total).toBe(300); // 251 + 49, numeric
    expect(typeof res.body.total).toBe('number');
    expect(res.body.paymentStatus).toBe('PENDING');
    expect(res.body.pickupLatitude).toBe(16.5062);
    expect(res.body.pickupLongitude).toBe(80.648);
    expect(res.body.items).toHaveLength(2);
  });

  it('aggregates duplicate menuItemIds cleanly', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.515,
        deliveryLongitude: 80.66,
        items: [
          { menuItemId: menuItem2Id, quantity: 2 },
          { menuItemId: menuItem2Id, quantity: 3 },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.total).toBe(245); // 5 * 49
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].quantity).toBe(5);
  });

  it('rejects invalid, unavailable, and cross-restaurant menu items and invalid quantities', async () => {
    // Non-existent restaurant
    const badRest = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: '00000000-0000-4000-8000-000000000000',
        deliveryLatitude: 16.51,
        deliveryLongitude: 80.65,
        items: [{ menuItemId: menuItem1Id, quantity: 1 }],
      });
    expect(badRest.status).toBe(404);

    // Cross-restaurant menu item
    const crossItem = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.51,
        deliveryLongitude: 80.65,
        items: [{ menuItemId: otherRestaurantMenuItemId, quantity: 1 }],
      });
    expect(crossItem.status).toBe(400);
    expect(crossItem.body.error.code).toBe('VALIDATION_ERROR');

    // Unavailable menu item
    const unavail = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.51,
        deliveryLongitude: 80.65,
        items: [{ menuItemId: unavailableMenuItemId, quantity: 1 }],
      });
    expect(unavail.status).toBe(400);
    expect(unavail.body.error.code).toBe('VALIDATION_ERROR');

    // Invalid quantities (0, negative, decimal, >50)
    for (const qty of [0, -2, 1.5, 51]) {
      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          restaurantId: restaurant1Id,
          deliveryLatitude: 16.51,
          deliveryLongitude: 80.65,
          items: [{ menuItemId: menuItem1Id, quantity: qty }],
        });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }

    // Empty items array
    const emptyItems = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.51,
        deliveryLongitude: 80.65,
        items: [],
      });
    expect(emptyItems.status).toBe(400);
  });

  it('blocks non-customers from creating orders', async () => {
    for (const token of [restaurant1Token, rider1Token, adminToken]) {
      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${token}`)
        .send({
          restaurantId: restaurant1Id,
          deliveryLatitude: 16.51,
          deliveryLongitude: 80.65,
          items: [{ menuItemId: menuItem1Id, quantity: 1 }],
        });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });
});

describe('Phase 3 — Idempotency-Key persistence & concurrency', () => {
  it('replays identical idempotent request without creating duplicate orders', async () => {
    const key = `idem-replay-${runId}`;
    const payload = {
      restaurantId: restaurant1Id,
      deliveryLatitude: 16.511,
      deliveryLongitude: 80.651,
      items: [{ menuItemId: menuItem1Id, quantity: 1 }],
    };

    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .set('Idempotency-Key', key)
      .send(payload);
    const second = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .set('Idempotency-Key', key)
      .send(payload);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.headers['idempotent-replay']).toBe('true');
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.total).toBe(first.body.total);

    const count = await prisma.idempotencyRecord.count({
      where: { customerId: customer1Id, key },
    });
    expect(count).toBe(1);
  });

  it('rejects reusing the same Idempotency-Key with a different payload', async () => {
    const key = `idem-conflict-${runId}`;

    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .set('Idempotency-Key', key)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.511,
        deliveryLongitude: 80.651,
        items: [{ menuItemId: menuItem1Id, quantity: 1 }],
      });
    expect(first.status).toBe(201);

    const conflict = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .set('Idempotency-Key', key)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.511,
        deliveryLongitude: 80.651,
        items: [{ menuItemId: menuItem1Id, quantity: 2 }],
      });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('handles 10 concurrent duplicate requests with the same Idempotency-Key safely', async () => {
    const key = `idem-concurrent-${runId}`;
    const payload = {
      restaurantId: restaurant1Id,
      deliveryLatitude: 16.512,
      deliveryLongitude: 80.652,
      items: [{ menuItemId: menuItem2Id, quantity: 2 }],
    };

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer1Token}`)
          .set('Idempotency-Key', key)
          .send(payload),
      ),
    );

    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(9);

    const uniqueOrderIds = new Set(responses.map((r) => r.body.id));
    expect(uniqueOrderIds.size).toBe(1);

    const orderCount = await prisma.idempotencyRecord.count({
      where: { customerId: customer1Id, key },
    });
    expect(orderCount).toBe(1);
  });

  it('scopes Idempotency-Key per customer', async () => {
    const key = `idem-shared-${runId}`;
    const payload = {
      restaurantId: restaurant1Id,
      deliveryLatitude: 16.513,
      deliveryLongitude: 80.653,
      items: [{ menuItemId: menuItem2Id, quantity: 1 }],
    };

    const r1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .set('Idempotency-Key', key)
      .send(payload);
    const r2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer2Token}`)
      .set('Idempotency-Key', key)
      .send(payload);

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r1.body.id).not.toBe(r2.body.id);
  });
});

describe('Phase 3 — Order state machine, cancellation & ownership access', () => {
  it('enforces payment precondition, valid lifecycle, dispatch enqueue hook, and strict role authorization', async () => {
    enqueuedPayloads.length = 0;

    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.515,
        deliveryLongitude: 80.66,
        items: [{ menuItemId: menuItem1Id, quantity: 1 }],
      });
    const orderId = createRes.body.id;

    // Cannot accept before payment succeeds
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    // Simulate payment succeeded (real webhook arrives in Phase 6)
    await prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: 'SUCCEEDED' },
    });

    // Illegal jump: PLACED -> READY
    const illegalJump = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'READY' });
    expect(illegalJump.status).toBe(409);
    expect(illegalJump.body.error.code).toBe('INVALID_STATE_TRANSITION');

    // Other restaurant cannot accept
    const otherRest = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant2Token}`)
      .send({ status: 'ACCEPTED' });
    expect(otherRest.status).toBe(403);

    // Customer cannot accept
    const custAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({ status: 'ACCEPTED' });
    expect(custAccept.status).toBe(403);

    // Restaurant accepts -> ACCEPTED
    const acceptRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.status).toBe('ACCEPTED');
    expect(enqueuedPayloads).toHaveLength(0);

    // Restaurant marks READY -> triggers dispatch publisher interface once
    const readyRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.status).toBe('READY');
    expect(enqueuedPayloads).toHaveLength(1);
    expect(enqueuedPayloads[0].orderId).toBe(orderId);

    // Customer cannot cancel once READY
    const lateCustCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({ status: 'CANCELLED' });
    expect(lateCustCancel.status).toBe(409);
    expect(lateCustCancel.body.error.code).toBe('INVALID_STATE_TRANSITION');

    // Restaurant cannot mark PICKED_UP
    const restPickup = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'PICKED_UP' });
    expect(restPickup.status).toBe(403);

    // Assign rider1 directly (Phase 5 will automate assignment via dispatch worker)
    await prisma.order.update({
      where: { id: orderId },
      data: { assignedRiderId: rider1Id },
    });

    // Unassigned rider2 cannot pick up or read the order
    const unassignedPickup = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider2Token}`)
      .send({ status: 'PICKED_UP' });
    expect(unassignedPickup.status).toBe(403);

    const unassignedRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${rider2Token}`);
    expect(unassignedRead.status).toBe(403);

    // Assigned rider1 picks up -> PICKED_UP
    const pickupRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ status: 'PICKED_UP' });
    expect(pickupRes.status).toBe(200);
    expect(pickupRes.body.status).toBe('PICKED_UP');

    // Restaurant cannot cancel after PICKED_UP
    const lateRestCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'CANCELLED' });
    expect(lateRestCancel.status).toBe(409);

    // Assigned rider1 delivers -> DELIVERED
    const deliveredRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ status: 'DELIVERED' });
    expect(deliveredRes.status).toBe(200);
    expect(deliveredRes.body.status).toBe('DELIVERED');

    // Terminal state rejects further transitions
    const afterDelivered = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CANCELLED' });
    expect(afterDelivered.status).toBe(409);

    // GET /api/orders/:id allowed for owner, restaurant, assigned rider, admin
    for (const token of [customer1Token, restaurant1Token, rider1Token, adminToken]) {
      const readRes = await request(app)
        .get(`/api/orders/${orderId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(readRes.status).toBe(200);
      expect(readRes.body.id).toBe(orderId);
      expect(readRes.body.status).toBe('DELIVERED');
      expect(readRes.body.total).toBe(125.5);
    }

    // GET /api/orders/:id denied for unrelated customer/restaurant/unauthenticated
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${customer2Token}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${restaurant2Token}`)).status,
    ).toBe(403);
    expect((await request(app).get(`/api/orders/${orderId}`)).status).toBe(401);
  });

  it('allows customer cancellation in PLACED and ACCEPTED states only', async () => {
    // Cancel in PLACED
    const o1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.515,
        deliveryLongitude: 80.66,
        items: [{ menuItemId: menuItem2Id, quantity: 1 }],
      });
    const cancel1 = await request(app)
      .post(`/api/orders/${o1.body.id}/status`)
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({ status: 'CANCELLED' });
    expect(cancel1.status).toBe(200);
    expect(cancel1.body.status).toBe('CANCELLED');

    // Other customer cannot cancel
    const o2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({
        restaurantId: restaurant1Id,
        deliveryLatitude: 16.515,
        deliveryLongitude: 80.66,
        items: [{ menuItemId: menuItem2Id, quantity: 1 }],
      });
    const denied = await request(app)
      .post(`/api/orders/${o2.body.id}/status`)
      .set('Authorization', `Bearer ${customer2Token}`)
      .send({ status: 'CANCELLED' });
    expect(denied.status).toBe(403);

    // Move o2 to ACCEPTED (after payment) and let owning customer cancel
    await prisma.order.update({
      where: { id: o2.body.id },
      data: { paymentStatus: 'SUCCEEDED' },
    });
    await request(app)
      .post(`/api/orders/${o2.body.id}/status`)
      .set('Authorization', `Bearer ${restaurant1Token}`)
      .send({ status: 'ACCEPTED' });
    const cancel2 = await request(app)
      .post(`/api/orders/${o2.body.id}/status`)
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({ status: 'CANCELLED' });
    expect(cancel2.status).toBe(200);
    expect(cancel2.body.status).toBe('CANCELLED');
  });
});
