import { OrderStatus, PaymentStatus } from './constants';

export const TRACKING_EVENT_NAMES = [
  'order.status',
  'rider.location',
  'rider.assignment',
  'order.completed',
] as const;

export type TrackingEventName = (typeof TRACKING_EVENT_NAMES)[number];

export interface RiderLocationEvent {
  riderId: string;
  orderId: string | null;
  latitude: number;
  longitude: number;
  recordedAt: string;
}

export interface OrderStatusEvent {
  orderId: string;
  status: OrderStatus;
  updatedAt: string;
}

export interface RiderAssignmentEvent {
  orderId: string;
  riderId: string;
  assignedAt: string;
}

export interface TrackingEventPayload {
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  assignment: {
    rider_id: string | null;
    assigned_at: string | null;
  };
  rider: {
    id: string;
    latitude: number;
    longitude: number;
    recorded_at: string;
    is_stale: boolean;
  } | null;
  distance_km: number | null;
  eta_minutes: number | null;
  eta_target: 'pickup' | 'delivery' | null;
  eta_note: 'straight-line estimate' | null;
  snapshot: boolean;
  reconnected_from_event_id: string | null;
  timestamp: string;
}

export interface TrackingEventMessage {
  event: TrackingEventName;
  id: string;
  data: TrackingEventPayload;
}

/**
 * Clean event-publishing contract for real-time tracking updates.
 * Phase 4 introduced publishRiderLocation; Phase 7 adds optional
 * publishOrderStatus and publishRiderAssignment hooks backed by Redis Pub/Sub.
 */
export interface TrackingEventPublisher {
  publishRiderLocation(event: RiderLocationEvent): Promise<void>;
  publishOrderStatus?(event: OrderStatusEvent): Promise<void>;
  publishRiderAssignment?(event: RiderAssignmentEvent): Promise<void>;
}
