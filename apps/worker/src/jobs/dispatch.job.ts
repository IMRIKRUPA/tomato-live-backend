import { Queue, Worker } from 'bullmq';
import {
  buildDispatchJobId,
  buildOfferTimeoutJobId,
  DISPATCH_JOB_DEFAULTS,
  DispatchJobData,
  OfferTimeoutJobData,
  QUEUE_NAMES,
} from '@tomato-live/shared';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { createRedisClient } from '../db/redis';
import { processOrderDispatch } from '../processors/dispatch.processor';
import {
  processOfferTimeout,
  runOverdueOffersSweep,
} from '../processors/offer-timeout.processor';

const OVERDUE_SWEEP_INTERVAL_MS = 10_000;
const OVERDUE_SCHEDULER_ID = 'overdue-offers-sweep-scheduler';

export interface DispatchJobsHandle {
  dispatchQueue: Queue<DispatchJobData>;
  timeoutQueue: Queue<OfferTimeoutJobData>;
  dispatchWorker: Worker<DispatchJobData>;
  timeoutWorker: Worker<OfferTimeoutJobData>;
  close: () => Promise<void>;
}

export async function startDispatchJobs(): Promise<DispatchJobsHandle> {
  const queueConn = createRedisClient(env.REDIS_URL || undefined, {
    maxRetriesPerRequest: null,
  });
  const dispatchWorkerConn = createRedisClient(env.REDIS_URL || undefined, {
    maxRetriesPerRequest: null,
  });
  const timeoutWorkerConn = createRedisClient(env.REDIS_URL || undefined, {
    maxRetriesPerRequest: null,
  });
  const geoConn = createRedisClient(env.REDIS_URL || undefined);

  const dispatchQueue = new Queue<DispatchJobData>(QUEUE_NAMES.DISPATCH, {
    connection: queueConn,
    defaultJobOptions: DISPATCH_JOB_DEFAULTS,
  });

  const timeoutQueue = new Queue<OfferTimeoutJobData>(QUEUE_NAMES.OFFER_TIMEOUT, {
    connection: queueConn,
    defaultJobOptions: DISPATCH_JOB_DEFAULTS,
  });

  const scheduleOfferTimeout = async (
    data: OfferTimeoutJobData,
    delayMs: number,
  ): Promise<void> => {
    await timeoutQueue.add('expire-offer', data, {
      jobId: buildOfferTimeoutJobId(data.offerId),
      delay: Math.max(0, delayMs),
    });
  };

  const scheduleRedispatch = async (data: DispatchJobData): Promise<void> => {
    await dispatchQueue.add('dispatch-order', data, {
      jobId: buildDispatchJobId(data.orderId, data.afterOfferId),
    });
  };

  // Recovery sweep ensures worker crashes never leave permanent reservations.
  await timeoutQueue.upsertJobScheduler(
    OVERDUE_SCHEDULER_ID,
    { every: OVERDUE_SWEEP_INTERVAL_MS },
    {
      name: 'sweep-overdue-offers',
      data: { offerId: '', orderId: '', riderId: '' },
    },
  );

  const dispatchWorker = new Worker<DispatchJobData>(
    QUEUE_NAMES.DISPATCH,
    async (job) => {
      return processOrderDispatch(job.data, {
        redis: geoConn,
        dispatchRadiusKm: env.DISPATCH_RADIUS_KM,
        offerTimeoutSeconds: env.OFFER_TIMEOUT_SECONDS,
        riderOfflineSeconds: env.RIDER_OFFLINE_SECONDS,
        scheduleOfferTimeout,
      });
    },
    {
      connection: dispatchWorkerConn,
      concurrency: 10,
    },
  );

  const timeoutWorker = new Worker<OfferTimeoutJobData>(
    QUEUE_NAMES.OFFER_TIMEOUT,
    async (job) => {
      if (job.name === 'sweep-overdue-offers') {
        return runOverdueOffersSweep({ scheduleRedispatch });
      }
      return processOfferTimeout(job.data, { scheduleRedispatch });
    },
    {
      connection: timeoutWorkerConn,
      concurrency: 10,
    },
  );

  dispatchWorker.on('failed', (job, err) => {
    logger.error(
      { err, jobId: job?.id, orderId: job?.data?.orderId, queue: QUEUE_NAMES.DISPATCH },
      'Order dispatch job failed',
    );
  });

  dispatchWorker.on('error', (err) => {
    logger.error({ err, queue: QUEUE_NAMES.DISPATCH }, 'Order dispatch worker error');
  });

  timeoutWorker.on('failed', (job, err) => {
    logger.error(
      { err, jobId: job?.id, offerId: job?.data?.offerId, queue: QUEUE_NAMES.OFFER_TIMEOUT },
      'Offer timeout job failed',
    );
  });

  timeoutWorker.on('error', (err) => {
    logger.error({ err, queue: QUEUE_NAMES.OFFER_TIMEOUT }, 'Offer timeout worker error');
  });

  logger.info(
    {
      dispatchQueue: QUEUE_NAMES.DISPATCH,
      timeoutQueue: QUEUE_NAMES.OFFER_TIMEOUT,
      dispatchRadiusKm: env.DISPATCH_RADIUS_KM,
      offerTimeoutSeconds: env.OFFER_TIMEOUT_SECONDS,
    },
    'Dispatch and offer-timeout BullMQ workers started',
  );

  return {
    dispatchQueue,
    timeoutQueue,
    dispatchWorker,
    timeoutWorker,
    close: async () => {
      await Promise.all([dispatchWorker.close(), timeoutWorker.close()]);
      await Promise.all([dispatchQueue.close(), timeoutQueue.close()]);
      await Promise.all([
        dispatchWorkerConn.quit().catch(() => dispatchWorkerConn.disconnect()),
        timeoutWorkerConn.quit().catch(() => timeoutWorkerConn.disconnect()),
        queueConn.quit().catch(() => queueConn.disconnect()),
        geoConn.quit().catch(() => geoConn.disconnect()),
      ]);
    },
  };
}
