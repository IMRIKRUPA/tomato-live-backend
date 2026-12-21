import { env } from './config/env';
import { logger } from './config/logger';
import { disconnectPrisma } from './db/prisma';
import { startDispatchJobs } from './jobs/dispatch.job';
import { startRiderOfflineJob } from './jobs/rider-offline.job';

type ShutdownHook = () => Promise<void>;

const shutdownHooks: ShutdownHook[] = [];
let shuttingDown = false;

export function registerShutdownHook(hook: ShutdownHook): void {
  shutdownHooks.push(hook);
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info({ signal }, 'Shutting down background worker');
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

export async function startWorker(): Promise<void> {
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
  registerShutdownHook(async () => {
    await Promise.all([offlineJob.close(), dispatchJobs.close()]);
    await disconnectPrisma();
  });
}

if (require.main === module) {
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  startWorker().catch((err) => {
    logger.error({ err }, 'Worker failed to start');
    process.exit(1);
  });
}
