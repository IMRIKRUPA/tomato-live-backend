import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  AppError,
  estimateEtaMinutes,
  formatErrorResponse,
  haversineDistanceKm,
  isValidLatitude,
  isValidLongitude,
} from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';

describe('Phase 1 — shared utilities', () => {
  it('computes Haversine distance accurately', () => {
    // Vijayawada to Hyderabad is roughly ~250-275 km straight-line
    const distance = haversineDistanceKm(
      { latitude: 16.5062, longitude: 80.648 },
      { latitude: 17.385, longitude: 78.4867 },
    );
    expect(distance).toBeGreaterThan(240);
    expect(distance).toBeLessThan(260);

    // Same point yields 0
    expect(
      haversineDistanceKm(
        { latitude: 16.5062, longitude: 80.648 },
        { latitude: 16.5062, longitude: 80.648 },
      ),
    ).toBe(0);
  });

  it('estimates ETA in minutes from distance and speed', () => {
    expect(estimateEtaMinutes(0, 20)).toBe(0);
    expect(estimateEtaMinutes(2, 20)).toBe(6);
    expect(estimateEtaMinutes(0.1, 20)).toBe(1);
  });

  it('validates coordinate bounds', () => {
    expect(isValidLatitude(16.5)).toBe(true);
    expect(isValidLatitude(91)).toBe(false);
    expect(isValidLongitude(80.6)).toBe(true);
    expect(isValidLongitude(-181)).toBe(false);
  });

  it('formats standard API error responses', () => {
    const formatted = formatErrorResponse('VALIDATION_ERROR', 'Bad input');
    expect(formatted).toEqual({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Bad input',
      },
    });

    const err = new AppError(403, 'FORBIDDEN', 'Denied');
    expect(err.statusCode).toBe(403);
    expect(err.code).toBe('FORBIDDEN');
  });
});

describe('Phase 1 — API health & error contract', () => {
  const app = createApp();

  it('returns 200 OK on GET /health', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.service).toBe('tomato-live-api');
    expect(res.body.status).toBe('ok');
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('returns standardized 404 error for unknown routes', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: 'NOT_FOUND',
        message: 'Route GET /api/does-not-exist not found',
      },
    });
  });

  it('returns standardized 400 error for malformed JSON', async () => {
    const res = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{"invalid":');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});
