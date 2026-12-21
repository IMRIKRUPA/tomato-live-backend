import 'dotenv/config';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import {
  disconnectRedisClient,
  getRedisClient,
  getRiderGeoPosition,
  prisma,
  removeRiderGeoLocations,
} from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import { errorHandler } from '../apps/api/src/middleware/errorHandler';
import { createEvalRouter } from '../apps/api/src/routes/eval.routes';

const app = createApp();
const redis = getRedisClient();

const createdRiderIds: string[] = [];
const createdRestaurantIds: string[] = [];
const createdCustomerIds: string[] = [];

afterAll(async () => {
  if (createdRiderIds.length > 0) {
    await removeRiderGeoLocations(redis, createdRiderIds);
    await prisma.riderLocation.deleteMany({ where: { riderId: { in: createdRiderIds } } });
  }

  const userIds: string[] = [];
  if (createdRiderIds.length > 0) {
    const rows = await prisma.rider.findMany({
      where: { id: { in: createdRiderIds } },
      select: { userId: true },
    });
    userIds.push(...rows.map((r) => r.userId));
  }
  if (createdRestaurantIds.length > 0) {
    const rows = await prisma.restaurant.findMany({
      where: { id: { in: createdRestaurantIds } },
      select: { userId: true },
    });
    userIds.push(...rows.map((r) => r.userId));
  }
  if (createdCustomerIds.length > 0) {
    const rows = await prisma.customer.findMany({
      where: { id: { in: createdCustomerIds } },
      select: { userId: true },
    });
    userIds.push(...rows.map((c) => c.userId));
  }

  if (userIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }

  await disconnectRedisClient();
  await prisma.$disconnect();
});

describe('Phase 9 — POST /api/eval/actors', () => {
  it('returns 404 when evaluation endpoints are disabled', async () => {
    const disabledApp = express();
    disabledApp.use(express.json());
    disabledApp.use('/api/eval', createEvalRouter(() => false));
    disabledApp.use(errorHandler);

    const res = await request(disabledApp)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5062, lng: 80.648 },
        rider_capacity: 2,
      });

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('validates counts and coordinates via Zod', async () => {
    const invalidPayloads = [
      { riders: 0, restaurants: 0, customers: 0, near: { lat: 16.5, lng: 80.6 } },
      { riders: -1, restaurants: 1, customers: 1, near: { lat: 16.5, lng: 80.6 } },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 95, lng: 80.6 } },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 16.5, lng: 190 } },
      { riders: 1, restaurants: 1, customers: 1, near: { lat: 16.5, lng: 80.6 }, rider_capacity: 0 },
    ];

    for (const payload of invalidPayloads) {
      const res = await request(app).post('/api/eval/actors').send(payload);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('creates real DB actors, Redis GEO locations, and valid JWTs matching the exact contract', async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 3,
        restaurants: 2,
        customers: 2,
        near: { lat: 16.5062, lng: 80.648 },
        rider_capacity: 2,
      });

    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(2);

    for (const rider of res.body.riders as Array<{ id: string; token: string; capacity: number }>) {
      expect(Object.keys(rider).sort()).toEqual(['capacity', 'id', 'token']);
      expect(rider.capacity).toBe(2);
      createdRiderIds.push(rider.id);

      const pos = await getRiderGeoPosition(redis, rider.id);
      expect(pos).not.toBeNull();
      const dbRider = await prisma.rider.findUnique({ where: { id: rider.id } });
      expect(dbRider?.isOnline).toBe(true);
      expect(dbRider?.capacity).toBe(2);
    }

    for (const rest of res.body.restaurants as Array<{ id: string; token: string }>) {
      expect(Object.keys(rest).sort()).toEqual(['id', 'token']);
      createdRestaurantIds.push(rest.id);
      const menuCount = await prisma.menuItem.count({ where: { restaurantId: rest.id } });
      expect(menuCount).toBe(1);
    }

    for (const cust of res.body.customers as Array<{ id: string; token: string }>) {
      expect(Object.keys(cust).sort()).toEqual(['id', 'token']);
      createdCustomerIds.push(cust.id);
    }

    // Confirm returned JWT tokens actually authenticate against /api/auth/me
    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${res.body.customers[0].token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.user.role).toBe('CUSTOMER');
  });
});
