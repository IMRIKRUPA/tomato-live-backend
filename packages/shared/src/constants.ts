export const USER_ROLES = ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
  'AWAITING_DISPATCH',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED'] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export const QUEUE_NAMES = {
  DISPATCH: 'order-dispatch',
  OFFER_TIMEOUT: 'offer-timeout',
  RIDER_OFFLINE: 'rider-offline-check',
  DEAD_LETTER: 'dispatch-dead-letter',
} as const;

export const REDIS_KEYS = {
  RIDERS_GEO: 'riders:geo',
  riderLastSeen: (riderId: string): string => `rider:${riderId}:last_seen`,
  orderTrackingChannel: (orderId: string): string => `tracking:order:${orderId}`,
  orderTrackingSeq: (orderId: string): string => `tracking:order:${orderId}:seq`,
} as const;

export const DEFAULT_CONFIG = {
  PORT: 3000,
  DISPATCH_RADIUS_KM: 5,
  OFFER_TIMEOUT_SECONDS: 30,
  RIDER_OFFLINE_SECONDS: 60,
  AVERAGE_RIDER_SPEED_KMH: 20,
  WEBHOOK_TOLERANCE_SECONDS: 300,
} as const;
