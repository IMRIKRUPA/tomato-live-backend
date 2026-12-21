import {
  OrderStatusEvent,
  RiderAssignmentEvent,
  RiderLocationEvent,
  TrackingEventPublisher,
} from '@tomato-live/shared';
import { logger } from '../config/logger';
import {
  buildOrderTrackingPayload,
  isTerminalOrderStatus,
} from '../services/tracking.service';
import { defaultTrackingBus, RedisTrackingBus } from './tracking.bus';

/**
 * Redis Pub/Sub implementation of Phase 4's TrackingEventPublisher interface.
 * Publishes authoritative order/rider/assignment snapshots strictly after DB commits.
 */
export class RedisTrackingEventPublisher implements TrackingEventPublisher {
  constructor(private readonly bus: RedisTrackingBus = defaultTrackingBus) {}

  async publishRiderLocation(event: RiderLocationEvent): Promise<void> {
    if (!event.orderId) {
      return;
    }

    try {
      const payload = await buildOrderTrackingPayload(event.orderId, {
        snapshot: false,
        riderCoordinateOverride: {
          riderId: event.riderId,
          latitude: event.latitude,
          longitude: event.longitude,
          recordedAt: event.recordedAt,
        },
      });
      if (!payload) return;
      await this.bus.publish(event.orderId, 'rider.location', payload);
    } catch (err) {
      logger.error(
        { err, orderId: event.orderId, riderId: event.riderId },
        'Failed to publish rider.location tracking event',
      );
    }
  }

  async publishOrderStatus(event: OrderStatusEvent): Promise<void> {
    try {
      const payload = await buildOrderTrackingPayload(event.orderId, {
        snapshot: false,
      });
      if (!payload) return;

      await this.bus.publish(event.orderId, 'order.status', payload);

      if (isTerminalOrderStatus(event.status)) {
        await this.bus.publish(event.orderId, 'order.completed', payload);
      }
    } catch (err) {
      logger.error(
        { err, orderId: event.orderId, status: event.status },
        'Failed to publish order.status tracking event',
      );
    }
  }

  async publishRiderAssignment(event: RiderAssignmentEvent): Promise<void> {
    try {
      const payload = await buildOrderTrackingPayload(event.orderId, {
        snapshot: false,
      });
      if (!payload) return;

      await this.bus.publish(event.orderId, 'rider.assignment', payload);
    } catch (err) {
      logger.error(
        { err, orderId: event.orderId, riderId: event.riderId },
        'Failed to publish rider.assignment tracking event',
      );
    }
  }
}

const defaultPublisher = new RedisTrackingEventPublisher(defaultTrackingBus);
let activeTrackingPublisher: TrackingEventPublisher = defaultPublisher;

export function setTrackingEventPublisher(publisher: TrackingEventPublisher): void {
  activeTrackingPublisher = publisher;
}

export function resetTrackingEventPublisher(): void {
  activeTrackingPublisher = defaultPublisher;
}

export function getTrackingEventPublisher(): TrackingEventPublisher {
  return activeTrackingPublisher;
}
