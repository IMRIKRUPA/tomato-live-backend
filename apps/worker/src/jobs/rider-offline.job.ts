import { Queue, Worker } from 'bullmq';
import { QUEUE_NAMES } from '@tomato-live/shared';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { createRedisClient } from '../db/redis';
import { runRiderOfflineSweep } from '../processors/rider-offline.processor';

const OFFLINE_SWEEP_INTERVAL_MS = 15_000;
const OFFLINE_SCHEDULER_ID = 'rider-offline-sweep-scheduler';

export interface RiderOfflineJobHandle {
  queue: Queue;
  worker: Worker;
  close: () => Promise<void>;
}

export async function startRiderOfflineJob(): Promise<RiderOfflineJobHandle> {
  const queueConnection = createRedisClient(env.REDIS_URL || undefined, {
    maxRetriesPerRequest: null,
  });
  const workerConnection = createRedisClient(env.REDIS_URL || undefined, {
    maxRetriesPerRequest: null,
  });
  const geoConnection = createRedisClient(env.REDIS_URL || undefined);

  const queue = new Queue(QUEUE_NAMES.RIDER_OFFLINE, {
    connection: queueConnection,
    defaultJobOptions: {
      removeOnComplete: 50,
      removeOnFail: 100,
    },
  });

  await queue.upsertJobScheduler(
    OFFLINE_SCHEDULER_ID,
    { every: OFFLINE_SWEEP_INTERVAL_MS },
    { name: 'sweep-stale-riders' },
  );

  const worker = new Worker(
    QUEUE_NAMES.RIDER_OFFLINE,
    async () => {
      return runRiderOfflineSweep({
        redis: geoConnection,
        offlineThresholdSeconds: env.RIDER_OFFLINE_SECONDS,
      });
    },
    {
      connection: workerConnection,
      concurrency: 1,
    },
  );

  worker.on('failed', (job, err) => {
    logger.error(
      { err, jobId: job?.id, queue: QUEUE_NAMES.RIDER_OFFLINE },
      'Rider offline sweep job failed',
    );
  });

  worker.on('error', (err) => {
    logger.error({ err, queue: QUEUE_NAMES.RIDER_OFFLINE }, 'Rider offline worker error');
  });

  logger.info(
    {
      queue: QUEUE_NAMES.RIDER_OFFLINE,
      intervalMs: OFFLINE_SWEEP_INTERVAL_MS,
      offlineThresholdSeconds: env.RIDER_OFFLINE_SECONDS,
    },
    'Rider offline detection job started',
  );

  return {
    queue,
    worker,
    close: async () => {
      await worker.close();
      await queue.close();
      await Promise.all([
        workerConnection.quit().catch(() => workerConnection.disconnect()),
        queueConnection.quit().catch(() => queueConnection.disconnect()),
        geoConnection.quit().catch(() => geoConnection.disconnect()),
      ]);
    },
  };
}
