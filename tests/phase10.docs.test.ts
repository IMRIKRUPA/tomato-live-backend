import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../apps/api/src/app';

const app = createApp();

const EXPECTED_PATHS = [
  '/health',
  '/api/auth/register',
  '/api/auth/login',
  '/api/auth/me',
  '/api/admin/users',
  '/api/orders',
  '/api/orders/{id}',
  '/api/orders/{id}/status',
  '/api/orders/{id}/track',
  '/api/riders/{id}/location',
  '/api/riders/{id}/offers',
  '/api/riders/{id}/offers/{offerId}/accept',
  '/api/payments/webhook',
  '/api/support/ask',
  '/api/eval/actors',
];

describe('Phase 10 — OpenAPI 3.1, Swagger UI & deployment configs', () => {
  it('serves a valid OpenAPI 3.1.0 specification at GET /docs/openapi.json covering every implemented route', async () => {
    const res = await request(app).get('/docs/openapi.json');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');

    const spec = res.body;
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info.title).toBe('Tomato Live Backend API');
    expect(spec.components.securitySchemes.bearerAuth).toBeDefined();

    const documentedPaths = Object.keys(spec.paths).sort();
    expect(documentedPaths).toEqual([...EXPECTED_PATHS].sort());

    // Confirm critical headers/contracts are documented
    const orderPostParams = spec.paths['/api/orders'].post.parameters;
    expect(orderPostParams.some((p: { name: string }) => p.name === 'Idempotency-Key')).toBe(true);

    const webhookPostParams = spec.paths['/api/payments/webhook'].post.parameters;
    expect(webhookPostParams.some((p: { name: string }) => p.name === 'X-Signature')).toBe(true);

    const sseGetParams = spec.paths['/api/orders/{id}/track'].get.parameters;
    expect(sseGetParams.some((p: { name: string }) => p.name === 'Last-Event-ID')).toBe(true);
  });

  it('serves interactive Swagger UI at GET /docs with CSP scoped only to /docs', async () => {
    const docsRes = await request(app).get('/docs').redirects(1);
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers['content-type']).toContain('text/html');
    expect(docsRes.text.toLowerCase()).toContain('swagger');
    expect(docsRes.headers['content-security-policy']).toContain("'unsafe-inline'");

    // API routes retain strict default Helmet CSP (no 'unsafe-inline' script-src)
    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers['content-security-policy']).not.toContain("script-src 'self' 'unsafe-inline'");
  });

  it('has valid vercel.json, render.yaml, and no hardcoded secrets in deployment files', () => {
    const rootDir = path.resolve(__dirname, '..');
    const vercelRaw = fs.readFileSync(path.join(rootDir, 'vercel.json'), 'utf8');
    const vercelCfg = JSON.parse(vercelRaw);
    expect(vercelCfg.buildCommand).toContain('npm run build');
    expect(vercelCfg.routes[0].dest).toBe('/api/index.ts');
    expect(fs.existsSync(path.join(rootDir, 'api/index.ts'))).toBe(true);

    const renderRaw = fs.readFileSync(path.join(rootDir, 'render.yaml'), 'utf8');
    expect(renderRaw).toContain('type: web');
    expect(renderRaw).toContain('plan: free');
    expect(renderRaw).toContain('buildCommand: npm ci --include=dev && npm run prisma:generate && npm run build');
    expect(renderRaw).toContain('startCommand: npm start');
    expect(renderRaw).toContain('healthCheckPath: /health');
    expect(renderRaw).toContain('DATABASE_URL');
    expect(renderRaw).toContain('REDIS_URL');
    expect(renderRaw).toContain('JWT_SECRET');
    expect(renderRaw).toContain('WEBHOOK_SECRET');
    expect(renderRaw).not.toContain('whsec_aiopen_r2_test');
    expect(renderRaw).not.toContain('postgresql://');
    expect(renderRaw).not.toContain('rediss://');
    expect(fs.existsSync(path.join(rootDir, 'scripts/start-combined.js'))).toBe(true);
  });
});
