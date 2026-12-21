import {
  createRedisClient,
  REDIS_KEYS,
  Redis,
  TrackingEventMessage,
  TrackingEventName,
  TrackingEventPayload,
} from '@tomato-live/shared';
import { env } from '../config/env';
import { logger } from '../config/logger';

export type TrackingMessageListener = (message: TrackingEventMessage) => void;

/**
 * Generates a unique, monotonically increasing event ID per order using Redis INCR.
 */
export async function nextTrackingEventId(
  redis: Redis,
  orderId: string,
): Promise<string> {
  const seq = await redis.incr(REDIS_KEYS.orderTrackingSeq(orderId));
  return `${seq}`;
}

/**
 * Reference-counted multiplexed Redis Pub/Sub manager.
 * Uses ONE Redis subscriber connection per API process and subscribes to each
 * order channel at most once regardless of how many SSE clients are attached.
 */
export class RedisTrackingBus {
  private subscriber: Redis | null = null;
  private publisher: Redis | null = null;
  private readonly channels = new Map<string, Set<TrackingMessageListener>>();
  private readonly pendingSubscribes = new Map<string, Promise<void>>();
  private onErrorHandler?: (err: unknown) => void;

  constructor(options?: {
    publisher?: Redis;
    onError?: (err: unknown) => void;
  }) {
    if (options?.publisher) {
      this.publisher = options.publisher;
    }
    this.onErrorHandler = options?.onError;
  }

  private getPublisher(): Redis {
    if (!this.publisher) {
      this.publisher = createRedisClient(env.REDIS_URL || undefined);
      this.publisher.on('error', (err) => {
        logger.error({ err }, 'Redis tracking publisher error');
        this.onErrorHandler?.(err);
      });
    }
    return this.publisher;
  }

  private getSubscriber(): Redis {
    if (!this.subscriber) {
      this.subscriber = createRedisClient(env.REDIS_URL || undefined);
      this.subscriber.on('error', (err) => {
        logger.error({ err }, 'Redis tracking subscriber error');
        this.onErrorHandler?.(err);
      });
      this.subscriber.on('message', (channel: string, rawMessage: string) => {
        this.dispatchMessage(channel, rawMessage);
      });
    }
    return this.subscriber;
  }

  private dispatchMessage(channel: string, rawMessage: string): void {
    const listeners = this.channels.get(channel);
    if (!listeners || listeners.size === 0) return;

    let parsed: TrackingEventMessage;
    try {
      parsed = JSON.parse(rawMessage) as TrackingEventMessage;
    } catch (err) {
      logger.error({ err, channel }, 'Failed to parse tracking event message');
      return;
    }

    for (const listener of listeners) {
      try {
        listener(parsed);
      } catch (err) {
        logger.error({ err, channel }, 'Tracking SSE listener threw an error');
      }
    }
  }

  async publish(
    orderId: string,
    event: TrackingEventName,
    payload: TrackingEventPayload,
  ): Promise<TrackingEventMessage> {
    const pub = this.getPublisher();
    const id = await nextTrackingEventId(pub, orderId);
    const message: TrackingEventMessage = {
      event,
      id,
      data: payload,
    };
    const channel = REDIS_KEYS.orderTrackingChannel(orderId);
    await pub.publish(channel, JSON.stringify(message));
    return message;
  }

  async nextEventId(orderId: string): Promise<string> {
    return nextTrackingEventId(this.getPublisher(), orderId);
  }

  async subscribe(
    orderId: string,
    listener: TrackingMessageListener,
  ): Promise<() => Promise<void>> {
    const channel = REDIS_KEYS.orderTrackingChannel(orderId);
    const sub = this.getSubscriber();

    let listeners = this.channels.get(channel);
    if (!listeners) {
      listeners = new Set();
      this.channels.set(channel, listeners);
    }
    listeners.add(listener);

    if (listeners.size === 1) {
      const subPromise = (async () => {
        try {
          await sub.subscribe(channel);
        } catch (err) {
          logger.error({ err, channel }, 'Redis SUBSCRIBE failed for tracking channel');
          this.onErrorHandler?.(err);
          throw err;
        } finally {
          this.pendingSubscribes.delete(channel);
        }
      })();
      this.pendingSubscribes.set(channel, subPromise);
      await subPromise;
    } else {
      const pending = this.pendingSubscribes.get(channel);
      if (pending) {
        await pending;
      }
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;

      const activeListeners = this.channels.get(channel);
      if (!activeListeners) return;

      activeListeners.delete(listener);
      if (activeListeners.size === 0) {
        this.channels.delete(channel);
        if (this.subscriber && this.subscriber.status === 'ready') {
          try {
            await this.subscriber.unsubscribe(channel);
          } catch (err) {
            logger.error({ err, channel }, 'Redis UNSUBSCRIBE failed for tracking channel');
            this.onErrorHandler?.(err);
          }
        }
      }
    };
  }

  getSubscribedChannelCount(): number {
    return this.channels.size;
  }

  getListenerCount(orderId: string): number {
    return this.channels.get(REDIS_KEYS.orderTrackingChannel(orderId))?.size ?? 0;
  }

  async close(): Promise<void> {
    this.channels.clear();
    this.pendingSubscribes.clear();

    const tasks: Promise<unknown>[] = [];
    if (this.subscriber) {
      const sub = this.subscriber;
      this.subscriber = null;
      if (sub.status !== 'end') {
        tasks.push(sub.quit().catch(() => sub.disconnect()));
      }
    }
    if (this.publisher) {
      const pub = this.publisher;
      this.publisher = null;
      if (pub.status !== 'end') {
        tasks.push(pub.quit().catch(() => pub.disconnect()));
      }
    }
    await Promise.all(tasks);
  }
}

export const defaultTrackingBus = new RedisTrackingBus();
