import { env } from './config/env';
import { logger } from './config/logger';
import { disconnectPrisma } from './db/prisma';
import { startDispatchJobs } from './jobs/dispatch.job';
import { startRiderOfflineJob } from './jobs/rider-offline.job';

type ShutdownHook = () => Promise<void>;

export interface WorkerHandle {
  close: (options?: { disconnectDb?: boolean }) => Promise<void>;
}

const shutdownHooks: ShutdownHook[] = [];
let shuttingDown = false;
let activeWorkerHandle: WorkerHandle | null = null;
let startPromise: Promise<WorkerHandle> | null = null;

export function registerShutdownHook(hook: ShutdownHook): void {
  shutdownHooks.push(hook);
}

export function isWorkerRunning(): boolean {
  return activeWorkerHandle !== null;
}

async function shutdownStandalone(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info({ signal }, 'Shutting down background worker');
  if (activeWorkerHandle) {
    try {
      await activeWorkerHandle.close({ disconnectDb: true });
    } catch (err) {
      logger.error({ err }, 'Error closing background worker');
    }
  }
  for (const hook of shutdownHooks) {
    try {
      await hook();
    } catch (err) {
      logger.error({ err }, 'Worker shutdown hook failed');
    }
  }
  logger.info('Background worker stopped cleanly');
  process.exit(0);
}

/**
 * Starts all BullMQ workers (rider offline sweep, dispatch, offer timeout).
 * Safe against duplicate invocation: if already running or starting in this process,
 * logs a warning and returns the existing WorkerHandle without spawning duplicate workers.
 */
export async function startWorker(): Promise<WorkerHandle> {
  if (activeWorkerHandle) {
    logger.warn('Background worker is already running; skipping duplicate startup');
    return activeWorkerHandle;
  }
  if (startPromise) {
    logger.warn('Background worker startup already in progress; awaiting existing startup');
    return startPromise;
  }

  startPromise = (async () => {
    logger.info(
      {
        env: env.NODE_ENV,
        dispatchRadiusKm: env.DISPATCH_RADIUS_KM,
        offerTimeoutSeconds: env.OFFER_TIMEOUT_SECONDS,
        riderOfflineSeconds: env.RIDER_OFFLINE_SECONDS,
      },
      'Starting Tomato Live background worker',
    );

    const [offlineJob, dispatchJobs] = await Promise.all([
      startRiderOfflineJob(),
      startDispatchJobs(),
    ]);

    let closePromise: Promise<void> | null = null;

    const handle: WorkerHandle = {
      close: (options?: { disconnectDb?: boolean }): Promise<void> => {
        if (closePromise) return closePromise;
        const disconnectDb = options?.disconnectDb ?? true;

        closePromise = (async () => {
          const results = await Promise.allSettled([
            offlineJob.close(),
            dispatchJobs.close(),
          ]);
          for (const result of results) {
            if (result.status === 'rejected') {
              logger.error({ err: result.reason }, 'Error closing BullMQ worker subsystem');
            }
          }
          if (disconnectDb) {
            try {
              await disconnectPrisma();
            } catch (err) {
              logger.error({ err }, 'Error disconnecting Prisma from worker');
            }
          }
          activeWorkerHandle = null;
          logger.info('Background worker stopped cleanly');
        })();

        return closePromise;
      },
    };

    activeWorkerHandle = handle;
    return handle;
  })();

  try {
    return await startPromise;
  } finally {
    startPromise = null;
  }
}

export async function stopWorker(options?: { disconnectDb?: boolean }): Promise<void> {
  if (!activeWorkerHandle) return;
  await activeWorkerHandle.close(options);
}

if (require.main === module) {
  process.on('SIGINT', () => void shutdownStandalone('SIGINT'));
  process.on('SIGTERM', () => void shutdownStandalone('SIGTERM'));

  startWorker().catch((err) => {
    logger.error({ err }, 'Worker failed to start');
    process.exit(1);
  });
}
