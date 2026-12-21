import 'dotenv/config';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  disconnectRedisClient,
  getRedisClient,
  prisma,
  removeRiderGeoLocations,
  setRiderGeoLocation,
} from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import { GeminiClientAdapter } from '../apps/api/src/services/gemini-support.client';
import { setGeminiClientAdapter } from '../apps/api/src/services/support.service';
import {
  calculateOrderDelayTool,
  classifyDelayReasonTool,
  executeAuthorizedSupportTool,
  getRiderLocationTool,
} from '../apps/api/src/services/support-tools.service';
import { hashPassword } from '../apps/api/src/utils/password';

const TEST_DOMAIN = '@phase8-test.tomato.local';
const runId = Date.now().toString(36);
const testPassword = 'StrongPassword123!';

const app = createApp();
const redis = getRedisClient();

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

async function createCustomOrder(overrides: Partial<{
  status: 'PLACED' | 'ACCEPTED' | 'READY' | 'AWAITING_DISPATCH' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
  paymentStatus: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  assignedRiderId: string | null;
  createdAt: Date;
  updatedAt: Date;
}> = {}) {
  const order = await prisma.order.create({
    data: {
      customerId: customer1Id,
      restaurantId: restaurant1Id,
      status: overrides.status ?? 'PLACED',
      paymentStatus: overrides.paymentStatus ?? 'PENDING',
      assignedRiderId: overrides.assignedRiderId ?? null,
      total: 250,
      pickupLatitude: 16.5062,
      pickupLongitude: 80.648,
      deliveryLatitude: 16.525,
      deliveryLongitude: 80.665,
      createdAt: overrides.createdAt ?? new Date(),
      items: {
        create: [{ name: 'Support Curry', quantity: 1, unitPrice: 250 }],
      },
    },
  });

  if (overrides.updatedAt) {
    // Prisma @updatedAt overrides on update(), so use raw SQL to set exact historical timestamps in tests.
    await prisma.$executeRaw`
      UPDATE "orders"
      SET "updated_at" = ${overrides.updatedAt}
      WHERE "id" = ${order.id}
    `;
  }

  createdOrderIds.push(order.id);
  return order.id;
}

async function cleanupTestData() {
  if (createdRiderIds.length > 0) {
    await removeRiderGeoLocations(redis, createdRiderIds);
    await prisma.riderLocation.deleteMany({ where: { riderId: { in: createdRiderIds } } });
  }
  if (createdOrderIds.length > 0) {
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
  const c1 = await request(app).post('/api/auth/register').send({
    name: 'Support Customer 1',
    email: `c1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customer1Token = c1.body.data.token;
  customer1Id = c1.body.data.user.profile.customerId;

  const c2 = await request(app).post('/api/auth/register').send({
    name: 'Support Customer 2',
    email: `c2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customer2Token = c2.body.data.token;

  const r1 = await request(app).post('/api/auth/register').send({
    name: 'Support Rest 1',
    email: `r1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Support Bistro',
    latitude: 16.5062,
    longitude: 80.648,
  });
  restaurant1Token = r1.body.data.token;
  restaurant1Id = r1.body.data.user.profile.restaurantId;

  const r2 = await request(app).post('/api/auth/register').send({
    name: 'Support Rest 2',
    email: `r2.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Other Bistro',
    latitude: 16.51,
    longitude: 80.65,
  });
  restaurant2Token = r2.body.data.token;

  const d1 = await request(app).post('/api/auth/register').send({
    name: 'Support Rider 1',
    email: `d1.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RIDER',
    capacity: 2,
  });
  rider1Token = d1.body.data.token;
  rider1Id = d1.body.data.user.profile.riderId;
  createdRiderIds.push(rider1Id);

  const d2 = await request(app).post('/api/auth/register').send({
    name: 'Support Rider 2',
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
      name: 'Support Admin',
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
      name: 'Support Curry',
      price: '250.00',
      isAvailable: true,
    },
  });
  menuItemId = item.id;
  expect(menuItemId).toBeTruthy();
});

afterEach(() => {
  setGeminiClientAdapter(null);
});

afterAll(async () => {
  setGeminiClientAdapter(null);
  await cleanupTestData();
  await disconnectRedisClient();
  await prisma.$disconnect();
});

describe('Phase 8 — Auth, ownership & input validation', () => {
  it('requires JWT, validates malformed input, and enforces role-based ownership across all 4 roles', async () => {
    const orderId = await createCustomOrder({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      assignedRiderId: rider1Id,
    });

    // Missing JWT
    expect(
      (await request(app).post('/api/support/ask').send({ question: 'Where is my order?' })).status,
    ).toBe(401);

    // Malformed questions
    for (const badBody of [
      {},
      { question: 'hi' },
      { question: 123 },
      { question: 'Where is my order?', order_id: 'not-a-uuid' },
    ]) {
      const res = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send(badBody);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }

    // Forbidden: other customer, other restaurant, unassigned rider
    for (const token of [customer2Token, restaurant2Token, rider2Token]) {
      const res = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${token}`)
        .send({ question: 'Where is this order?', order_id: orderId });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }

    // Spoofed customer_id in body cannot bypass authorization
    const spoofRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer2Token}`)
      .send({
        question: 'Where is my order?',
        order_id: orderId,
        customer_id: customer1Id,
      });
    expect(spoofRes.status).toBe(403);

    // Allowed: owning customer, owning restaurant, assigned rider, admin
    for (const token of [customer1Token, restaurant1Token, rider1Token, adminToken]) {
      const res = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${token}`)
        .send({ question: 'Where is my order?', order_id: orderId });
      expect(res.status).toBe(200);
      expect(res.body.order_id).toBe(orderId);
      expect(res.body.evidence.status).toBe('PICKED_UP');
      expect(res.body.mode).toBe('fallback'); // GEMINI_API_KEY unset in local .env
    }
  });
});

describe('Phase 8 — Genuine Gemini function calling & fallback', () => {
  it('executes real multi-turn tool calls requested by Gemini and feeds actual DB results back to Gemini', async () => {
    const orderId = await createCustomOrder({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      assignedRiderId: rider1Id,
    });
    const now = new Date();
    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: true, lastLocationAt: now },
    });
    await setRiderGeoLocation(redis, {
      riderId: rider1Id,
      latitude: 16.512,
      longitude: 80.652,
      recordedAtMs: now.getTime(),
      ttlSeconds: 300,
    });

    const capturedToolResponses: Array<Record<string, unknown>> = [];
    const mockAdapter: GeminiClientAdapter = {
      generateWithTools: vi
        .fn()
        // Turn 1: Gemini requests getOrderStatus and getRiderLocation
        .mockResolvedValueOnce({
          functionCalls: [
            { name: 'getOrderStatus', args: { orderId } },
            { name: 'getRiderLocation', args: { orderId } },
          ],
          modelContent: {
            role: 'model',
            parts: [
              { functionCall: { name: 'getOrderStatus', args: { orderId } } },
              { functionCall: { name: 'getRiderLocation', args: { orderId } } },
            ],
          },
        })
        // Turn 2: Gemini reads real tool results and returns grounded answer
        .mockImplementationOnce(async ({ contents }) => {
          const lastUserTurn = contents[contents.length - 1];
          for (const part of lastUserTurn.parts ?? []) {
            if ('functionResponse' in part && part.functionResponse) {
              capturedToolResponses.push(part.functionResponse as Record<string, unknown>);
            }
          }
          return {
            text: 'Your order is currently PICKED_UP and the rider is on the way (straight-line ETA estimate provided).',
          };
        }),
    };

    setGeminiClientAdapter(mockAdapter);

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({ question: 'Where is my order and what is the ETA?', order_id: orderId });

    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('gemini');
    expect(res.body.order_id).toBe(orderId);
    expect(res.body.tools_used).toEqual(['getOrderStatus', 'getRiderLocation']);
    expect(res.body.evidence.status).toBe('PICKED_UP');
    expect(res.body.evidence.rider_location.available).toBe(true);
    expect(res.body.evidence.rider_location.eta_note).toBe('straight-line estimate');

    // Confirm real DB results were returned to Gemini inside functionResponse parts
    expect(capturedToolResponses).toHaveLength(2);
    expect(capturedToolResponses[0].name).toBe('getOrderStatus');
    expect(capturedToolResponses[1].name).toBe('getRiderLocation');
  });

  it('blocks unauthorized tool calls attempting to access a different order', async () => {
    const order1 = await createCustomOrder({ status: 'PLACED', paymentStatus: 'PENDING' });
    const order2 = await createCustomOrder({ status: 'READY', paymentStatus: 'SUCCEEDED' });

    // Simulate model trying to switch to order2 when caller authorized order1
    await expect(
      executeAuthorizedSupportTool(
        { id: 'u1', role: 'CUSTOMER', customerId: customer1Id },
        'getOrderStatus',
        { orderId: order2 },
        order1,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Simulate unsupported tool name rejected cleanly
    await expect(
      executeAuthorizedSupportTool(
        { id: 'u1', role: 'CUSTOMER', customerId: customer1Id },
        'executeArbitrarySql',
        { sql: 'SELECT * FROM users' },
        order1,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('falls back safely to database-grounded response when Gemini throws an error', async () => {
    const orderId = await createCustomOrder({
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      updatedAt: new Date(Date.now() - 10 * 60_000),
    });

    const failingAdapter: GeminiClientAdapter = {
      generateWithTools: vi.fn(async () => {
        throw new Error('Gemini API 503 unavailable - secret_token_should_not_leak');
      }),
    };
    setGeminiClientAdapter(failingAdapter);

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer1Token}`)
      .send({ question: 'Why is my order late?', order_id: orderId });

    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('fallback');
    expect(res.body.order_id).toBe(orderId);
    expect(res.body.tools_used).toEqual([
      'getOrderStatus',
      'calculateOrderDelay',
      'classifyDelayReason',
    ]);
    expect(res.body.evidence.delay_classification.category).toBe('RIDER_ASSIGNMENT_DELAY');
    expect(JSON.stringify(res.body)).not.toContain('secret_token_should_not_leak');
  });
});

describe('Phase 8 — Grounded location, delay calculation & classification tools', () => {
  const actor = () => ({ id: 'cust1', role: 'CUSTOMER' as const, customerId: customer1Id });

  it('reports unavailable location when missing or stale without inventing coordinates', async () => {
    const orderId = await createCustomOrder({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      assignedRiderId: rider1Id,
    });

    await removeRiderGeoLocations(redis, [rider1Id]);
    await prisma.riderLocation.deleteMany({ where: { riderId: rider1Id } });
    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: true, lastLocationAt: null },
    });

    const missing = await getRiderLocationTool(actor(), orderId);
    expect(missing.available).toBe(false);
    expect(missing.latitude).toBeNull();
    expect(missing.eta_minutes).toBeNull();
    expect(missing.reason).toBe('no_location_recorded');

    const staleAt = new Date(Date.now() - 120_000);
    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: false, lastLocationAt: staleAt },
    });
    await setRiderGeoLocation(redis, {
      riderId: rider1Id,
      latitude: 16.51,
      longitude: 80.65,
      recordedAtMs: staleAt.getTime(),
      ttlSeconds: 300,
    });

    const stale = await getRiderLocationTool(actor(), orderId);
    expect(stale.available).toBe(false);
    expect(stale.is_stale).toBe(true);
    expect(stale.latitude).toBeNull();
    expect(stale.eta_minutes).toBeNull();
  });

  it('distinguishes insufficient evidence from measured delay and classifies all key delay reasons with evidence', async () => {
    const now = new Date();
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);

    // 1. Brand-new PLACED order -> insufficient evidence
    const freshOrder = await createCustomOrder({
      status: 'PLACED',
      paymentStatus: 'PENDING',
      createdAt: minutesAgo(1),
      updatedAt: minutesAgo(1),
    });
    const freshDelay = await calculateOrderDelayTool(actor(), freshOrder, now);
    expect(freshDelay.has_promised_delivery_time).toBe(false);
    expect(freshDelay.evidence_sufficient).toBe(false);
    expect(freshDelay.is_delayed).toBeNull();
    const freshReason = await classifyDelayReasonTool(actor(), freshOrder, now);
    expect(freshReason.category).toBe('INSUFFICIENT_EVIDENCE');

    // 2. Payment delay (>5 min unpaid)
    const unpaidOld = await createCustomOrder({
      status: 'PLACED',
      paymentStatus: 'PENDING',
      createdAt: minutesAgo(12),
      updatedAt: minutesAgo(12),
    });
    expect((await classifyDelayReasonTool(actor(), unpaidOld, now)).category).toBe('PAYMENT_DELAY');

    // 3. Restaurant preparation delay (ACCEPTED > 20 min)
    const slowPrep = await createCustomOrder({
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
      createdAt: minutesAgo(30),
      updatedAt: minutesAgo(25),
    });
    const prepClass = await classifyDelayReasonTool(actor(), slowPrep, now);
    expect(prepClass.category).toBe('RESTAURANT_PREPARATION_DELAY');
    expect(prepClass.evidence_sufficient).toBe(true);

    // 4. Rider assignment delay (AWAITING_DISPATCH)
    const awaiting = await createCustomOrder({
      status: 'AWAITING_DISPATCH',
      paymentStatus: 'SUCCEEDED',
      createdAt: minutesAgo(20),
      updatedAt: minutesAgo(8),
    });
    expect((await classifyDelayReasonTool(actor(), awaiting, now)).category).toBe(
      'RIDER_ASSIGNMENT_DELAY',
    );

    // 5. Location update delay (rider assigned, stale coords)
    const staleAt = minutesAgo(5);
    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: false, lastLocationAt: staleAt },
    });
    const locDelay = await createCustomOrder({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      assignedRiderId: rider1Id,
      createdAt: minutesAgo(35),
      updatedAt: minutesAgo(10),
    });
    expect((await classifyDelayReasonTool(actor(), locDelay, now)).category).toBe(
      'LOCATION_UPDATE_DELAY',
    );

    // 6. Rider travel delay (PICKED_UP, fresh coords, elapsed + ETA > 45 min)
    await prisma.rider.update({
      where: { id: rider1Id },
      data: { isOnline: true, lastLocationAt: now },
    });
    await setRiderGeoLocation(redis, {
      riderId: rider1Id,
      latitude: 16.51,
      longitude: 80.65,
      recordedAtMs: now.getTime(),
      ttlSeconds: 300,
    });
    const travelDelay = await createCustomOrder({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      assignedRiderId: rider1Id,
      createdAt: minutesAgo(50),
      updatedAt: minutesAgo(15),
    });
    const travelCheck = await calculateOrderDelayTool(actor(), travelDelay, now);
    expect(travelCheck.evidence_sufficient).toBe(true);
    expect(travelCheck.is_delayed).toBe(true);
    expect((await classifyDelayReasonTool(actor(), travelDelay, now)).category).toBe(
      'RIDER_TRAVEL_DELAY',
    );
  });
});
