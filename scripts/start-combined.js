'use strict';

/**
 * Combined single-process production entrypoint for Render Free Web Service.
 * Starts both the Express API server (listening on 0.0.0.0:$PORT) and the
 * BullMQ background workers inside the same Node.js process with:
 * - Duplicate worker startup prevention (single-flight guard)
 * - Ordered graceful shutdown on SIGTERM / SIGINT
 * - Shared Prisma client lifecycle cleanup
 */

const { createLogger, disconnectPrisma, disconnectRedisClient } = require('../packages/shared/dist/index.js');
const { startApiServer } = require('../apps/api/dist/server.js');
const { startWorker } = require('../apps/worker/dist/worker.js');

const logger = createLogger('tomato-live-combined');
const SHUTDOWN_TIMEOUT_MS = 25_000;

let started = false;
let shuttingDown = false;
let apiHandle = null;
let workerHandle = null;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info({ signal }, 'Shutting down combined API + worker service');

  const forceTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  if (typeof forceTimer.unref === 'function') {
    forceTimer.unref();
  }

  try {
    // 1. Stop accepting new HTTP requests & close open SSE streams first
    if (apiHandle) {
      await apiHandle.close({ disconnectSharedResources: false });
    }
    // 2. Drain & close BullMQ workers cleanly
    if (workerHandle) {
      await workerHandle.close({ disconnectDb: false });
    }
    // 3. Disconnect shared Redis client and Prisma client once
    const results = await Promise.allSettled([
      disconnectRedisClient(),
      disconnectPrisma(),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.error({ err: result.reason }, 'Error disconnecting shared infrastructure client');
      }
    }
    clearTimeout(forceTimer);
    logger.info('Combined API + worker service stopped cleanly');
    process.exit(exitCode);
  } catch (err) {
    clearTimeout(forceTimer);
    logger.error({ err }, 'Error during combined graceful shutdown');
    process.exit(1);
  }
}

async function main() {
  if (started) {
    logger.warn('Combined service already started; ignoring duplicate start call');
    return;
  }
  started = true;

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM', 0);
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT', 0);
  });

  // Start HTTP API first so Render detects the bound $PORT promptly.
  apiHandle = await startApiServer({ host: '0.0.0.0' });

  try {
    workerHandle = await startWorker();
  } catch (err) {
    logger.error({ err }, 'BullMQ worker failed to start; shutting down combined service');
    await shutdown('WORKER_STARTUP_FAILURE', 1);
    return;
  }

  logger.info(
    { port: apiHandle.port, pid: process.pid },
    'Combined Tomato Live API + BullMQ worker service is ready',
  );
}

if (require.main === module) {
  main().catch((err) => {
    logger.error({ err }, 'Combined service failed to start');
    void shutdown('STARTUP_FAILURE', 1);
  });
}

module.exports = { main, shutdown };
