import 'dotenv/config';
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError, prisma } from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import {
  assertOwnership,
  requireCustomerSelfOrAdmin,
  requireRestaurantSelfOrAdmin,
  requireRiderSelfOrAdmin,
} from '../apps/api/src/middleware/auth';
import { hashPassword } from '../apps/api/src/utils/password';

const TEST_DOMAIN = '@phase2-test.tomato.local';
const runId = Date.now().toString(36);
const customerEmail = `customer.${runId}${TEST_DOMAIN}`;
const restaurantEmail = `restaurant.${runId}${TEST_DOMAIN}`;
const riderEmail = `rider.${runId}${TEST_DOMAIN}`;
const adminEmail = `admin.${runId}${TEST_DOMAIN}`;
const testPassword = 'StrongPassword123!';

const app = createApp();

let customerToken = '';
let customerId = '';
let restaurantToken = '';
let restaurantId = '';
let riderToken = '';
let riderId = '';
let adminToken = '';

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
  const riders = await prisma.rider.findMany({
    where: { userId: { in: userIds } },
    select: { id: true },
  });

  const customerIds = customers.map((c) => c.id);
  const restaurantIds = restaurants.map((r) => r.id);
  const riderIds = riders.map((r) => r.id);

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
});

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

describe('Phase 2 — Registration, password hashing & validation', () => {
  it('registers a customer with hashed password and returns a JWT', async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Alice Customer',
      email: customerEmail,
      password: testPassword,
      role: 'CUSTOMER',
    });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data.token).toBe('string');
    expect(res.body.data.user.role).toBe('CUSTOMER');
    expect(res.body.data.user.passwordHash).toBeUndefined();
    expect(res.body.data.user.profile.customerId).toBeTruthy();

    customerToken = res.body.data.token;
    customerId = res.body.data.user.profile.customerId;

    const dbUser = await prisma.user.findUnique({ where: { email: customerEmail } });
    expect(dbUser).not.toBeNull();
    expect(dbUser?.passwordHash).not.toBe(testPassword);
    expect(dbUser?.passwordHash.startsWith('$2')).toBe(true);
  });

  it('registers a restaurant with coordinates', async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Bob Owner',
      email: restaurantEmail,
      password: testPassword,
      role: 'RESTAURANT',
      restaurantName: 'Tomato Bistro',
      latitude: 16.5062,
      longitude: 80.648,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.user.role).toBe('RESTAURANT');
    expect(res.body.data.user.profile.restaurantId).toBeTruthy();
    expect(res.body.data.user.profile.name).toBe('Tomato Bistro');

    restaurantToken = res.body.data.token;
    restaurantId = res.body.data.user.profile.restaurantId;
  });

  it('registers a rider with capacity', async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Charlie Rider',
      email: riderEmail,
      password: testPassword,
      role: 'RIDER',
      capacity: 2,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.user.role).toBe('RIDER');
    expect(res.body.data.user.profile.riderId).toBeTruthy();
    expect(res.body.data.user.profile.capacity).toBe(2);
    expect(res.body.data.user.profile.activeLoad).toBe(0);
    expect(res.body.data.user.profile.reservedLoad).toBe(0);

    riderToken = res.body.data.token;
    riderId = res.body.data.user.profile.riderId;
  });

  it('rejects duplicate email registration with 409 CONFLICT', async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Duplicate User',
      email: customerEmail,
      password: testPassword,
      role: 'CUSTOMER',
    });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'CONFLICT',
      },
    });
  });

  it('blocks public self-registration as ADMIN', async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Sneaky Admin',
      email: `sneaky.${runId}${TEST_DOMAIN}`,
      password: testPassword,
      role: 'ADMIN',
    });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects invalid input via Zod validation with consistent error format', async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'A',
      email: 'not-an-email',
      password: 'short',
      role: 'RIDER',
      capacity: 50,
    });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(res.body.error.details)).toBe(true);
  });
});

describe('Phase 2 — Login, JWT verification & RBAC', () => {
  beforeAll(async () => {
    const hash = await hashPassword(testPassword);
    await prisma.user.create({
      data: {
        name: 'System Admin',
        email: adminEmail,
        passwordHash: hash,
        role: 'ADMIN',
      },
    });
  });

  it('logs in all four roles (customer, restaurant, rider, admin)', async () => {
    const emails = [customerEmail, restaurantEmail, riderEmail, adminEmail];
    const expectedRoles = ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'];

    for (let i = 0; i < emails.length; i++) {
      const res = await request(app).post('/api/auth/login').send({
        email: emails[i],
        password: testPassword,
      });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.user.role).toBe(expectedRoles[i]);
      expect(res.body.data.user.passwordHash).toBeUndefined();
      expect(typeof res.body.data.token).toBe('string');

      if (expectedRoles[i] === 'ADMIN') {
        adminToken = res.body.data.token;
      }
    }
  });

  it('rejects wrong password and unknown email identically with 401', async () => {
    const wrongPass = await request(app).post('/api/auth/login').send({
      email: customerEmail,
      password: 'WrongPassword999!',
    });
    const unknownEmail = await request(app).post('/api/auth/login').send({
      email: `missing.${runId}${TEST_DOMAIN}`,
      password: testPassword,
    });

    expect(wrongPass.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPass.body.error.code).toBe('UNAUTHORIZED');
    expect(wrongPass.body.error.message).toBe(unknownEmail.body.error.message);
  });

  it('protects GET /api/auth/me against missing, malformed, tampered, and expired JWTs', async () => {
    const okRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.user.email).toBe(customerEmail);

    const noToken = await request(app).get('/api/auth/me');
    expect(noToken.status).toBe(401);

    const badScheme = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Basic ${customerToken}`);
    expect(badScheme.status).toBe(401);

    const tampered = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${customerToken}tampered`);
    expect(tampered.status).toBe(401);

    const expiredToken = jwt.sign(
      { sub: 'fake-user', role: 'CUSTOMER' },
      process.env.JWT_SECRET as string,
      { expiresIn: -10 },
    );
    const expiredRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${expiredToken}`);
    expect(expiredRes.status).toBe(401);
  });

  it('restricts GET /api/admin/users to ADMIN role only', async () => {
    for (const token of [customerToken, restaurantToken, riderToken]) {
      const res = await request(app)
        .get('/api/admin/users')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }

    const adminRes = await request(app)
      .get('/api/admin/users?limit=10&offset=0')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.success).toBe(true);
    expect(adminRes.body.data.total).toBeGreaterThanOrEqual(4);
    for (const u of adminRes.body.data.users) {
      expect(u.passwordHash).toBeUndefined();
    }
  });
});

describe('Phase 2 — Ownership verification helpers', () => {
  const invokeMiddleware = (
    mw: (req: Request, res: Response, next: (err?: unknown) => void) => void,
    user: Request['user'],
    params: Record<string, string>,
  ): unknown => {
    let capturedErr: unknown;
    mw({ user, params } as unknown as Request, {} as Response, (err?: unknown) => {
      capturedErr = err;
    });
    return capturedErr;
  };

  it('enforces customer, restaurant, and rider ownership and allows ADMIN', () => {
    expect(() => assertOwnership('c1', 'c1', 'order')).not.toThrow();
    expect(() => assertOwnership('c1', 'c2', 'order')).toThrow(AppError);

    expect(
      invokeMiddleware(
        requireCustomerSelfOrAdmin('id'),
        { id: 'u1', role: 'CUSTOMER', customerId: 'c1' },
        { id: 'c1' },
      ),
    ).toBeUndefined();
    expect(
      invokeMiddleware(
        requireCustomerSelfOrAdmin('id'),
        { id: 'u1', role: 'CUSTOMER', customerId: 'c1' },
        { id: 'c2' },
      ),
    ).toBeInstanceOf(AppError);

    expect(
      invokeMiddleware(
        requireRestaurantSelfOrAdmin('id'),
        { id: 'u2', role: 'RESTAURANT', restaurantId: 'r1' },
        { id: 'r2' },
      ),
    ).toBeInstanceOf(AppError);

    expect(
      invokeMiddleware(
        requireRiderSelfOrAdmin('id'),
        { id: 'u3', role: 'RIDER', riderId: 'd1' },
        { id: 'd2' },
      ),
    ).toBeInstanceOf(AppError);

    expect(
      invokeMiddleware(
        requireRiderSelfOrAdmin('id'),
        { id: 'admin1', role: 'ADMIN' },
        { id: 'd2' },
      ),
    ).toBeUndefined();
  });
});

describe('Phase 2 — PostgreSQL database constraints & concurrency guards', () => {
  it('enforces unique assignments, unique payment events, unique idempotency keys, capacity check, and single pending offer per order', async () => {
    const order = await prisma.order.create({
      data: {
        customerId,
        restaurantId,
        total: 250,
        pickupLatitude: 16.5062,
        pickupLongitude: 80.648,
        deliveryLatitude: 16.51,
        deliveryLongitude: 80.65,
        items: {
          create: [{ name: 'Margherita Pizza', quantity: 1, unitPrice: 250 }],
        },
      },
    });

    // 1. Unique assignment per order
    await prisma.assignment.create({
      data: { orderId: order.id, riderId },
    });
    await expect(
      prisma.assignment.create({
        data: { orderId: order.id, riderId },
      }),
    ).rejects.toThrow();

    // 2. Unique payment event replay guard
    const eventId = `evt_test_${runId}`;
    await prisma.paymentEvent.create({
      data: {
        providerEventId: eventId,
        orderId: order.id,
        eventType: 'payment.succeeded',
      },
    });
    await expect(
      prisma.paymentEvent.create({
        data: {
          providerEventId: eventId,
          orderId: order.id,
          eventType: 'payment.succeeded',
        },
      }),
    ).rejects.toThrow();

    // 3. Unique (customerId, key) idempotency guard
    const idemKey = `idem_${runId}`;
    await prisma.idempotencyRecord.create({
      data: {
        customerId,
        key: idemKey,
        requestHash: 'abc123',
        orderId: order.id,
      },
    });
    await expect(
      prisma.idempotencyRecord.create({
        data: {
          customerId,
          key: idemKey,
          requestHash: 'abc123',
          orderId: order.id,
        },
      }),
    ).rejects.toThrow();

    // 4. Rider capacity CHECK constraint (active_load + reserved_load <= capacity)
    await expect(
      prisma.rider.update({
        where: { id: riderId },
        data: { activeLoad: 2, reservedLoad: 1 },
      }),
    ).rejects.toThrow();

    // 5. Partial unique index: only one PENDING dispatch offer per order
    await prisma.dispatchOffer.create({
      data: {
        orderId: order.id,
        riderId,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 30_000),
      },
    });
    await expect(
      prisma.dispatchOffer.create({
        data: {
          orderId: order.id,
          riderId,
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 30_000),
        },
      }),
    ).rejects.toThrow();
  });
});
