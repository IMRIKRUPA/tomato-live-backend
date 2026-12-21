import { NextFunction, Request, Response } from 'express';
import { AppError, TrackingEventMessage } from '@tomato-live/shared';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { defaultTrackingBus, RedisTrackingBus } from '../events/tracking.bus';
import {
  assertCanTrackOrder,
  buildOrderTrackingPayload,
  getTrackableOrderAuth,
  isTerminalOrderStatus,
} from '../services/tracking.service';

const activeCloseHandlers = new Set<() => Promise<void>>();

export async function closeAllTrackingStreams(): Promise<void> {
  const handlers = Array.from(activeCloseHandlers);
  activeCloseHandlers.clear();
  await Promise.all(handlers.map((close) => close()));
}

export function getActiveTrackingStreamCount(): number {
  return activeCloseHandlers.size;
}

function writeSseEvent(res: Response, message: TrackingEventMessage): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`id: ${message.id}\n`);
  res.write(`event: ${message.event}\n`);
  res.write(`data: ${JSON.stringify(message.data)}\n\n`);
}

function writeSseHeartbeat(res: Response): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
}

export function createTrackOrderController(
  bus: RedisTrackingBus = defaultTrackingBus,
  heartbeatIntervalMs: number = env.SSE_HEARTBEAT_SECONDS * 1000,
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
      }

      const orderId = req.params.id;
      // Validate existence & ownership BEFORE opening the SSE stream
      const orderAuth = await getTrackableOrderAuth(orderId);
      assertCanTrackOrder(req.user, orderAuth);

      const rawLastEventId = req.header('Last-Event-ID');
      const lastEventId =
        typeof rawLastEventId === 'string' && rawLastEventId.trim().length > 0
          ? rawLastEventId.trim()
          : null;

      // Open SSE stream headers (disable buffering for proxies such as Nginx/Vercel)
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      let closed = false;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let unsubscribe: (() => Promise<void>) | null = null;
      let snapshotSent = false;
      const bufferedEvents: TrackingEventMessage[] = [];

      const cleanup = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        activeCloseHandlers.delete(cleanup);

        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (unsubscribe) {
          const fn = unsubscribe;
          unsubscribe = null;
          await fn();
        }
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      };

      activeCloseHandlers.add(cleanup);
      req.on('close', () => {
        void cleanup();
      });
      res.on('close', () => {
        void cleanup();
      });
      res.on('error', (err) => {
        logger.debug({ err, orderId }, 'SSE response stream error');
        void cleanup();
      });

      // Subscribe BEFORE fetching initial snapshot so no event is missed between read and subscribe.
      unsubscribe = await bus.subscribe(orderId, (message) => {
        if (closed) return;
        if (!snapshotSent) {
          bufferedEvents.push(message);
          return;
        }
        writeSseEvent(res, message);
        if (message.event === 'order.completed') {
          void cleanup();
        }
      });

      if (closed) {
        return;
      }

      const snapshotPayload = await buildOrderTrackingPayload(orderId, {
        snapshot: true,
        reconnectedFromEventId: lastEventId,
      });

      if (!snapshotPayload || closed) {
        await cleanup();
        return;
      }

      const snapshotEventId = await bus.nextEventId(orderId);
      const isTerminal = isTerminalOrderStatus(snapshotPayload.status);
      const initialEventName = isTerminal ? 'order.completed' : 'order.status';

      writeSseEvent(res, {
        event: initialEventName,
        id: snapshotEventId,
        data: snapshotPayload,
      });

      snapshotSent = true;

      if (isTerminal) {
        await cleanup();
        return;
      }

      // Flush any live events buffered while the initial snapshot query ran.
      for (const buffered of bufferedEvents) {
        if (closed) break;
        writeSseEvent(res, buffered);
        if (buffered.event === 'order.completed') {
          await cleanup();
          return;
        }
      }
      bufferedEvents.length = 0;

      heartbeatTimer = setInterval(() => {
        writeSseHeartbeat(res);
      }, heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    } catch (err) {
      if (!res.headersSent) {
        next(err);
      } else {
        logger.error({ err, orderId: req.params.id }, 'SSE tracking stream error after headers sent');
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
    }
  };
}

export const trackOrderController = createTrackOrderController();
