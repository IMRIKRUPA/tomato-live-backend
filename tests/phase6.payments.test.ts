import 'dotenv/config';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import { computeWebhookSignature } from '../apps/api/src/utils/webhook-signature';

const TEST_DOMAIN = '@phase6-test.tomato.local';
const runId = Date.now().toString(36);
const testPassword = 'StrongPassword123!';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET as string;

const app = createApp();

let customerToken = '';
let customerId = '';
let restaurantToken = '';
let restaurantId = '';
let menuItemId = '';

const createdOrderIds: string[] = [];

function signRawBody(rawBody: string, timestamp?: number, secret: string = WEBHOOK_SECRET): string {
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const sig = computeWebhookSignature(secret, ts, Buffer.from(rawBody, 'utf8'));
  return `t=${ts},v1=${sig}`;
}

async function createUnpaidOrder(quantity = 1) {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .send({
      restaurantId,
      deliveryLatitude: 16.515,
      deliveryLongitude: 80.66,
      items: [{ menuItemId, quantity }],
    });
  expect(res.status).toBe(201);
  createdOrderIds.push(res.body.id);
  return res.body as { id: string; status: string; total: number; paymentStatus: string };
}

async function cleanupTestData() {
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
  if (userIds.length === 0) return;

  const orders = await prisma.order.findMany({
    where: {
      OR: [{ customerId }, { restaurantId }],
    },
    select: { id: true },
  });
  const orderIds = orders.map((o) => o.id);
  if (orderIds.length > 0) {
    await prisma.paymentEvent.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  }

  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

beforeAll(async () => {
  expect(WEBHOOK_SECRET).toBeTruthy();

  const c = await request(app).post('/api/auth/register').send({
    name: 'Phase6 Customer',
    email: `c.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'CUSTOMER',
  });
  customerToken = c.body.data.token;
  customerId = c.body.data.user.profile.customerId;

  const rest = await request(app).post('/api/auth/register').send({
    name: 'Phase6 Restaurant Owner',
    email: `rest.${runId}${TEST_DOMAIN}`,
    password: testPassword,
    role: 'RESTAURANT',
    restaurantName: 'Webhook Bistro',
    latitude: 16.5062,
    longitude: 80.648,
  });
  restaurantToken = rest.body.data.token;
  restaurantId = rest.body.data.user.profile.restaurantId;

  const item = await prisma.menuItem.create({
    data: {
      restaurantId,
      name: 'Signature Biryani',
      price: '250.00',
      isAvailable: true,
    },
  });
  menuItemId = item.id;
});

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

describe('Phase 6 — Payment webhook signature verification & raw body handling', () => {
  it('accepts a valid signature computed over exact non-canonical raw JSON and enables order acceptance', async () => {
    const order = await createUnpaidOrder(1); // total = 250
    // Deliberately include unusual whitespace & key order to prove raw bytes (not JSON.stringify) are verified
    const rawBody = `{  "data" : { "amount": 250 , "order_id": "${order.id}" }, "type":"payment.succeeded", "id":"evt_valid_${runId}" }`;

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(rawBody))
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.paymentStatus).toBe('SUCCEEDED');
    expect(res.body.data.eventId).toBe(`evt_valid_${runId}`);

    const dbOrder = await prisma.order.findUnique({ where: { id: order.id } });
    expect(dbOrder?.paymentStatus).toBe('SUCCEEDED');

    const eventCount = await prisma.paymentEvent.count({
      where: { providerEventId: `evt_valid_${runId}` },
    });
    expect(eventCount).toBe(1);

    // Order can now be ACCEPTED by the restaurant
    const acceptRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.status).toBe('ACCEPTED');
  });

  it('rejects missing, malformed, invalid, tampered, and expired signatures without mutating DB', async () => {
    const order = await createUnpaidOrder(1);
    const eventId = `evt_bad_sig_${runId}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 250 },
    });

    // Missing signature
    const missing = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(rawBody);
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('SIGNATURE_INVALID');

    // Malformed signatures
    for (const badHeader of [
      'invalid-format',
      't=abc,v1=1234',
      `t=${Math.floor(Date.now() / 1000)}`,
      'v1=' + 'a'.repeat(64),
      `t=${Math.floor(Date.now() / 1000)},v1=not-hex`,
    ]) {
      const res = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', badHeader)
        .send(rawBody);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SIGNATURE_INVALID');
    }

    // Wrong secret (forged signature)
    const forged = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(rawBody, undefined, 'wrong_secret_key'))
      .send(rawBody);
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe('SIGNATURE_INVALID');

    // Tampered whitespace after signing (proves raw body is checked)
    const tampered = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(rawBody))
      .send(`${rawBody} `);
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe('SIGNATURE_INVALID');

    // Expired timestamp (past & future)
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const futureTs = Math.floor(Date.now() / 1000) + 600;
    for (const ts of [oldTs, futureTs]) {
      const res = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signRawBody(rawBody, ts))
        .send(rawBody);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('TIMESTAMP_EXPIRED');
    }

    // Order remains PENDING and no PaymentEvent recorded
    const dbOrder = await prisma.order.findUnique({ where: { id: order.id } });
    expect(dbOrder?.paymentStatus).toBe('PENDING');
    expect(
      await prisma.paymentEvent.count({ where: { providerEventId: eventId } }),
    ).toBe(0);
  });
});

describe('Phase 6 — Replay protection, amount checks & atomicity', () => {
  it('rejects mismatched payment amount and keeps order unpaid without recording event', async () => {
    const order = await createUnpaidOrder(1); // total = 250
    const eventId = `evt_mismatch_${runId}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 249.99 },
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(rawBody))
      .send(rawBody);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');

    const dbOrder = await prisma.order.findUnique({ where: { id: order.id } });
    expect(dbOrder?.paymentStatus).toBe('PENDING');
    expect(await prisma.paymentEvent.count({ where: { providerEventId: eventId } })).toBe(0);
  });

  it('rejects duplicate webhook event IDs (sequential replay)', async () => {
    const order = await createUnpaidOrder(2); // total = 500
    const eventId = `evt_replay_${runId}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 500 },
    });

    const first = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(rawBody))
      .send(rawBody);
    expect(first.status).toBe(200);

    const replay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(rawBody))
      .send(rawBody);
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('REPLAY_DETECTED');

    expect(await prisma.paymentEvent.count({ where: { providerEventId: eventId } })).toBe(1);
  });

  it('handles 10 concurrent duplicate webhook deliveries safely (exactly 1 succeeds)', async () => {
    const order = await createUnpaidOrder(1); // total = 250
    const eventId = `evt_conc_${runId}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 250 },
    });
    const sig = signRawBody(rawBody);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', sig)
          .send(rawBody),
      ),
    );

    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);

    expect(await prisma.paymentEvent.count({ where: { providerEventId: eventId } })).toBe(1);
    expect((await prisma.order.findUnique({ where: { id: order.id } }))?.paymentStatus).toBe(
      'SUCCEEDED',
    );
  });

  it('handles invalid order IDs, unsupported event types, and payment.failed safely', async () => {
    // Non-UUID order ID
    const badUuidBody = JSON.stringify({
      id: `evt_bad_uuid_${runId}`,
      type: 'payment.succeeded',
      data: { order_id: 'not-a-uuid', amount: 250 },
    });
    const badUuidRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(badUuidBody))
      .send(badUuidBody);
    expect(badUuidRes.status).toBe(400);
    expect(badUuidRes.body.error.code).toBe('VALIDATION_ERROR');

    // Non-existent UUID order ID
    const missingOrderBody = JSON.stringify({
      id: `evt_missing_ord_${runId}`,
      type: 'payment.succeeded',
      data: { order_id: '00000000-0000-4000-8000-000000000000', amount: 250 },
    });
    const missingOrderRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(missingOrderBody))
      .send(missingOrderBody);
    expect(missingOrderRes.status).toBe(404);
    expect(missingOrderRes.body.error.code).toBe('NOT_FOUND');

    // Unsupported event type
    const order = await createUnpaidOrder(1);
    const unsupportedBody = JSON.stringify({
      id: `evt_unsupported_${runId}`,
      type: 'payment.refunded_unknown',
      data: { order_id: order.id, amount: 250 },
    });
    const unsupportedRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(unsupportedBody))
      .send(unsupportedBody);
    expect(unsupportedRes.status).toBe(400);
    expect(unsupportedRes.body.error.code).toBe('VALIDATION_ERROR');
    expect((await prisma.order.findUnique({ where: { id: order.id } }))?.paymentStatus).toBe(
      'PENDING',
    );

    // payment.failed marks PENDING -> FAILED
    const failBody = JSON.stringify({
      id: `evt_fail_${runId}`,
      type: 'payment.failed',
      data: { order_id: order.id, amount: 250 },
    });
    const failRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawBody(failBody))
      .send(failBody);
    expect(failRes.status).toBe(200);
    expect(failRes.body.data.paymentStatus).toBe('FAILED');
    expect((await prisma.order.findUnique({ where: { id: order.id } }))?.paymentStatus).toBe(
      'FAILED',
    );
  });
});
