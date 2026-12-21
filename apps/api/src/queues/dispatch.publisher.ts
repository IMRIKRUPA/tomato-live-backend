import { Queue } from 'bullmq';
import {
  buildDispatchJobId,
  DISPATCH_JOB_DEFAULTS,
  DispatchJobData,
  QUEUE_NAMES,
  Redis,
} from '@tomato-live/shared';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { createRedisClient } from '../db/redis';

export interface DispatchEnqueuePayload {
  orderId: string;
  restaurantId: string;
  pickupLatitude: number;
  pickupLongitude: number;
  attempt?: number;
  afterOfferId?: string;
}

/**
 * Integration contract for asynchronous order dispatch enqueueing.
 * Order HTTP handlers depend only on this interface and never perform rider matching.
 */
export interface DispatchPublisher {
  enqueueOrderDispatch(payload: DispatchEnqueuePayload): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Real BullMQ dispatch publisher. Lazily opens its Redis queue connection
 * on first enqueue so stateless tests and health checks remain lightweight.
 */
export class BullMqDispatchPublisher implements DispatchPublisher {
  private queue: Queue<DispatchJobData> | null = null;
  private connection: Redis | null = null;

  private getQueue(): Queue<DispatchJobData> {
    if (!this.queue) {
      this.connection = createRedisClient(env.REDIS_URL || undefined, {
        maxRetriesPerRequest: null,
      });
      this.queue = new Queue<DispatchJobData>(QUEUE_NAMES.DISPATCH, {
        connection: this.connection,
        defaultJobOptions: DISPATCH_JOB_DEFAULTS,
      });
    }
    return this.queue;
  }

  async enqueueOrderDispatch(payload: DispatchEnqueuePayload): Promise<void> {
    const queue = this.getQueue();
    const jobId = buildDispatchJobId(payload.orderId, payload.afterOfferId);

    const jobData: DispatchJobData = {
      orderId: payload.orderId,
      restaurantId: payload.restaurantId,
      pickupLatitude: payload.pickupLatitude,
      pickupLongitude: payload.pickupLongitude,
      attempt: payload.attempt ?? 1,
      ...(payload.afterOfferId ? { afterOfferId: payload.afterOfferId } : {}),
    };

    await queue.add('dispatch-order', jobData, { jobId });

    logger.info(
      { orderId: payload.orderId, restaurantId: payload.restaurantId, jobId },
      'Enqueued order dispatch job',
    );
  }

  async close(): Promise<void> {
    if (this.queue) {
      const q = this.queue;
      this.queue = null;
      await q.close();
    }
    if (this.connection) {
      const conn = this.connection;
      this.connection = null;
      if (conn.status !== 'end') {
        await conn.quit();
      }
    }
  }
}

const defaultPublisher = new BullMqDispatchPublisher();
let activePublisher: DispatchPublisher = defaultPublisher;

export function setDispatchPublisher(publisher: DispatchPublisher): void {
  activePublisher = publisher;
}

export function resetDispatchPublisher(): void {
  activePublisher = defaultPublisher;
}

export function getDispatchPublisher(): DispatchPublisher {
  return activePublisher;
}

export async function closeDispatchPublisher(): Promise<void> {
  if (defaultPublisher.close) {
    await defaultPublisher.close();
  }
  if (activePublisher !== defaultPublisher && activePublisher.close) {
    await activePublisher.close();
  }
}
