import {
  AppError,
  Coordinates,
  estimateEtaMinutes,
  getRiderGeoPosition,
  haversineDistanceKm,
  OrderStatus,
  TrackingEventPayload,
} from '@tomato-live/shared';
import { env } from '../config/env';
import { prisma } from '../db/prisma';
import { getRedisClient } from '../db/redis';
import { AuthenticatedUser } from '../types/express';

const TERMINAL_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'DELIVERED',
  'CANCELLED',
]);

export function isTerminalOrderStatus(status: OrderStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export interface OrderTrackingSnapshotOptions {
  snapshot?: boolean;
  reconnectedFromEventId?: string | null;
  riderCoordinateOverride?: {
    riderId: string;
    latitude: number;
    longitude: number;
    recordedAt: string;
  };
  now?: Date;
}

/**
 * Fetches an order strictly for tracking ownership verification.
 * Returns only non-sensitive IDs and coordinates.
 */
export async function getTrackableOrderAuth(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      customerId: true,
      restaurantId: true,
      assignedRiderId: true,
      status: true,
    },
  });
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }
  return order;
}

export function assertCanTrackOrder(
  actor: AuthenticatedUser,
  order: {
    customerId: string;
    restaurantId: string;
    assignedRiderId: string | null;
  },
): void {
  const allowed =
    actor.role === 'ADMIN' ||
    (actor.role === 'CUSTOMER' && actor.customerId === order.customerId) ||
    (actor.role === 'RESTAURANT' && actor.restaurantId === order.restaurantId) ||
    (actor.role === 'RIDER' &&
      actor.riderId !== undefined &&
      order.assignedRiderId !== null &&
      actor.riderId === order.assignedRiderId);

  if (!allowed) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
  }
}

/**
 * Builds an authoritative tracking payload from PostgreSQL + Redis GEO.
 * Computes straight-line Haversine distance & ETA ONLY when the order is active
 * and fresh rider coordinates exist. Never invents locations or ETAs.
 */
export async function buildOrderTrackingPayload(
  orderId: string,
  options: OrderTrackingSnapshotOptions = {},
): Promise<TrackingEventPayload | null> {
  const now = options.now ?? new Date();
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      paymentStatus: true,
      pickupLatitude: true,
      pickupLongitude: true,
      deliveryLatitude: true,
      deliveryLongitude: true,
      assignedRiderId: true,
      updatedAt: true,
      assignment: {
        select: {
          riderId: true,
          assignedAt: true,
        },
      },
      assignedRider: {
        select: {
          id: true,
          isOnline: true,
          lastLocationAt: true,
        },
      },
    },
  });

  if (!order) return null;

  const assignedRiderId = order.assignedRiderId ?? order.assignment?.riderId ?? null;
  const assignedAt = order.assignment?.assignedAt
    ? order.assignment.assignedAt.toISOString()
    : null;

  let riderInfo: TrackingEventPayload['rider'] = null;
  let freshCoordinates: Coordinates | null = null;

  if (assignedRiderId) {
    const offlineThresholdMs = env.RIDER_OFFLINE_SECONDS * 1000;

    if (
      options.riderCoordinateOverride &&
      options.riderCoordinateOverride.riderId === assignedRiderId
    ) {
      const ov = options.riderCoordinateOverride;
      const recordedMs = new Date(ov.recordedAt).getTime();
      const isStale = now.getTime() - recordedMs > offlineThresholdMs;

      riderInfo = {
        id: assignedRiderId,
        latitude: ov.latitude,
        longitude: ov.longitude,
        recorded_at: ov.recordedAt,
        is_stale: isStale,
      };
      if (!isStale) {
        freshCoordinates = { latitude: ov.latitude, longitude: ov.longitude };
      }
    } else {
      // Prefer Redis GEO for latest coordinates, fallback to PostgreSQL history if absent.
      const redis = getRedisClient();
      const geoPos = await getRiderGeoPosition(redis, assignedRiderId).catch(() => null);
      const lastLocationAt = order.assignedRider?.lastLocationAt ?? null;

      if (geoPos && lastLocationAt) {
        const isStale =
          !order.assignedRider?.isOnline ||
          now.getTime() - lastLocationAt.getTime() > offlineThresholdMs;

        riderInfo = {
          id: assignedRiderId,
          latitude: geoPos.latitude,
          longitude: geoPos.longitude,
          recorded_at: lastLocationAt.toISOString(),
          is_stale: isStale,
        };
        if (!isStale) {
          freshCoordinates = geoPos;
        }
      } else {
        const latestDbLocation = await prisma.riderLocation.findFirst({
          where: { riderId: assignedRiderId },
          orderBy: { recordedAt: 'desc' },
          select: { latitude: true, longitude: true, recordedAt: true },
        });

        if (latestDbLocation) {
          const isStale =
            !order.assignedRider?.isOnline ||
            now.getTime() - latestDbLocation.recordedAt.getTime() > offlineThresholdMs;

          riderInfo = {
            id: assignedRiderId,
            latitude: latestDbLocation.latitude,
            longitude: latestDbLocation.longitude,
            recorded_at: latestDbLocation.recordedAt.toISOString(),
            is_stale: isStale,
          };
          if (!isStale) {
            freshCoordinates = {
              latitude: latestDbLocation.latitude,
              longitude: latestDbLocation.longitude,
            };
          }
        }
      }
    }
  }

  let distanceKm: number | null = null;
  let etaMinutes: number | null = null;
  let etaTarget: 'pickup' | 'delivery' | null = null;
  let etaNote: 'straight-line estimate' | null = null;

  if (!isTerminalOrderStatus(order.status) && freshCoordinates !== null) {
    const isPickedUp = order.status === 'PICKED_UP';
    const target: Coordinates = isPickedUp
      ? { latitude: order.deliveryLatitude, longitude: order.deliveryLongitude }
      : { latitude: order.pickupLatitude, longitude: order.pickupLongitude };

    const rawDistance = haversineDistanceKm(freshCoordinates, target);
    distanceKm = Number(rawDistance.toFixed(3));
    etaMinutes = estimateEtaMinutes(rawDistance, env.AVERAGE_RIDER_SPEED_KMH);
    etaTarget = isPickedUp ? 'delivery' : 'pickup';
    etaNote = 'straight-line estimate';
  }

  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    assignment: {
      rider_id: assignedRiderId,
      assigned_at: assignedAt,
    },
    rider: riderInfo,
    distance_km: distanceKm,
    eta_minutes: etaMinutes,
    eta_target: etaTarget,
    eta_note: etaNote,
    snapshot: options.snapshot ?? false,
    reconnected_from_event_id: options.reconnectedFromEventId ?? null,
    timestamp: now.toISOString(),
  };
}
