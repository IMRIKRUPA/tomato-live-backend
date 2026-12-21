import 'dotenv/config';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { disconnectPrisma, disconnectRedisClient } from '@tomato-live/shared';
import { startApiServer } from '../apps/api/src/server';
import { isWorkerRunning, startWorker } from '../apps/worker/src/worker';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to get free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status === 200) {
        return;
      }
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

describe('Combined Render Web Service runtime (API + BullMQ Worker)', () => {
  it('prevents duplicate worker startup and shuts down cleanly', async () => {
    expect(isWorkerRunning()).toBe(false);

    const [first, second] = await Promise.all([startWorker(), startWorker()]);
    expect(first).toBe(second);
    expect(isWorkerRunning()).toBe(true);

    // Subsequent call after startup completes still returns the exact same handle
    const third = await startWorker();
    expect(third).toBe(first);

    await first.close({ disconnectDb: false });
    expect(isWorkerRunning()).toBe(false);
    await first.close({ disconnectDb: false }); // idempotent repeat close
  });

  it('starts API server on explicit PORT and closes idempotently', async () => {
    const port = await getFreePort();
    const api = await startApiServer({ port, host: '127.0.0.1' });
    expect(api.port).toBe(port);

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as { success: boolean; status: string };
    expect(body.success).toBe(true);
    expect(body.status).toBe('ok');

    await api.close({ disconnectSharedResources: false });
    await api.close({ disconnectSharedResources: false }); // idempotent repeat close

    await Promise.all([disconnectRedisClient(), disconnectPrisma()]);
  });

  it('runs compiled API + BullMQ worker via scripts/start-combined.js and exits cleanly on SIGTERM', async () => {
    const port = await getFreePort();
    const scriptPath = path.resolve(__dirname, '..', 'scripts', 'start-combined.js');

    const child = spawn(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        LOG_LEVEL: 'error',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    try {
      await waitForHealth(`http://127.0.0.1:${port}/health`);

      const docsRes = await fetch(`http://127.0.0.1:${port}/docs/openapi.json`);
      expect(docsRes.status).toBe(200);

      // Give BullMQ worker a brief moment to complete startup inside the same process
      await new Promise((r) => setTimeout(r, 800));
      expect(child.exitCode).toBeNull();

      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      child.kill('SIGTERM');

      const exitCode = await exitPromise;
      expect(exitCode, `stderr was: ${stderr}`).toBe(0);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});
