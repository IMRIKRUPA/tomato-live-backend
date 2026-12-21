import { AppError, OrderStatus, PaymentStatus, UserRole } from '@tomato-live/shared';

/**
 * Allowed order state transitions:
 *   PLACED -> ACCEPTED | CANCELLED
 *   ACCEPTED -> READY | CANCELLED
 *   READY -> AWAITING_DISPATCH | PICKED_UP | CANCELLED
 *   AWAITING_DISPATCH -> READY | PICKED_UP | CANCELLED
 *   PICKED_UP -> DELIVERED
 *   DELIVERED -> (terminal)
 *   CANCELLED -> (terminal)
 */
const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['AWAITING_DISPATCH', 'PICKED_UP', 'CANCELLED'],
  AWAITING_DISPATCH: ['READY', 'PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const RESTAURANT_ALLOWED_TARGETS: ReadonlySet<OrderStatus> = new Set([
  'ACCEPTED',
  'READY',
  'CANCELLED',
]);

const RIDER_ALLOWED_TARGETS: ReadonlySet<OrderStatus> = new Set([
  'PICKED_UP',
  'DELIVERED',
]);

const CUSTOMER_CANCELLABLE_FROM: ReadonlySet<OrderStatus> = new Set([
  'PLACED',
  'ACCEPTED',
]);

export interface TransitionContext {
  currentStatus: OrderStatus;
  targetStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  actorRole: UserRole;
  isOwningCustomer: boolean;
  isOwningRestaurant: boolean;
  isAssignedRider: boolean;
}

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/**
 * Validates both the order state machine transition and actor authorization,
 * including payment precondition before accepting an order.
 */
export function validateOrderStatusTransition(ctx: TransitionContext): void {
  const {
    currentStatus,
    targetStatus,
    paymentStatus,
    actorRole,
    isOwningCustomer,
    isOwningRestaurant,
    isAssignedRider,
  } = ctx;

  // Check actor-level permission first so unauthorized actors cannot probe transitions
  if (actorRole === 'CUSTOMER') {
    if (!isOwningCustomer) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update your own orders');
    }
    if (targetStatus !== 'CANCELLED') {
      throw new AppError(403, 'FORBIDDEN', 'Customers can only cancel eligible orders');
    }
    if (!CUSTOMER_CANCELLABLE_FROM.has(currentStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Order cannot be cancelled by customer in status ${currentStatus}`,
      );
    }
  } else if (actorRole === 'RESTAURANT') {
    if (!isOwningRestaurant) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update orders for your restaurant');
    }
    if (!RESTAURANT_ALLOWED_TARGETS.has(targetStatus)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Restaurants cannot transition orders to ${targetStatus}`,
      );
    }
  } else if (actorRole === 'RIDER') {
    if (!isAssignedRider) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can update this order');
    }
    if (!RIDER_ALLOWED_TARGETS.has(targetStatus)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Riders cannot transition orders to ${targetStatus}`,
      );
    }
  } else if (actorRole !== 'ADMIN') {
    throw new AppError(403, 'FORBIDDEN', 'Role is not permitted to update order status');
  }

  // Validate state machine transition
  if (!isLegalTransition(currentStatus, targetStatus)) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Illegal order status transition from ${currentStatus} to ${targetStatus}`,
    );
  }

  // Orders must not be accepted before payment succeeds
  if (targetStatus === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment succeeds',
    );
  }
}
