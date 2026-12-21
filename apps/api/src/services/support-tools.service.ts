import { AppError, OrderStatus, PaymentStatus } from '@tomato-live/shared';
import { env } from '../config/env';
import { prisma } from '../db/prisma';
import { supportToolParamsSchema } from '../schemas/support.schemas';
import { AuthenticatedUser } from '../types/express';
import {
  assertCanTrackOrder,
  buildOrderTrackingPayload,
  isTerminalOrderStatus,
} from './tracking.service';

export const SUPPORT_TOOL_NAMES = [
  'getOrderStatus',
  'getRiderLocation',
  'calculateOrderDelay',
  'classifyDelayReason',
] as const;

export type SupportToolName = (typeof SUPPORT_TOOL_NAMES)[number];

export type DelayCategory =
  | 'PAYMENT_DELAY'
  | 'RESTAURANT_PREPARATION_DELAY'
  | 'RIDER_ASSIGNMENT_DELAY'
  | 'RIDER_TRAVEL_DELAY'
  | 'LOCATION_UPDATE_DELAY'
  | 'INSUFFICIENT_EVIDENCE'
  | 'NO_DELAY_DETECTED';

// Reference operational thresholds (NOT promised customer delivery times).
const THRESHOLDS_MINUTES = {
  PAYMENT_WAIT: 5,
  RESTAURANT_PREP: 20,
  DISPATCH_WAIT: 5,
  TOTAL_REFERENCE: 45,
} as const;

function minutesBetween(start: Date, end: Date): number {
  return Number(Math.max(0, (end.getTime() - start.getTime()) / 60_000).toFixed(2));
}

async function resolveAuthorizedOrder(
  actor: AuthenticatedUser,
  requestedOrderId?: string,
) {
  if (requestedOrderId) {
    const order = await prisma.order.findUnique({
      where: { id: requestedOrderId },
      select: {
        id: true,
        customerId: true,
        restaurantId: true,
        assignedRiderId: true,
        status: true,
        paymentStatus: true,
        total: true,
        createdAt: true,
        updatedAt: true,
        assignment: {
          select: {
            riderId: true,
            assignedAt: true,
            deliveredAt: true,
          },
        },
        assignedRider: {
          select: {
            id: true,
            isOnline: true,
            lastLocationAt: true,
          },
        },
        dispatchOffers: {
          select: {
            status: true,
            createdAt: true,
            expiresAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
        items: {
          select: { quantity: true },
        },
      },
    });

    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    assertCanTrackOrder(actor, order);
    return order;
  }

  // No explicit orderId: select most recent order strictly scoped to JWT identity.
  let whereClause: Record<string, unknown>;
  if (actor.role === 'CUSTOMER' && actor.customerId) {
    whereClause = { customerId: actor.customerId };
  } else if (actor.role === 'RESTAURANT' && actor.restaurantId) {
    whereClause = { restaurantId: actor.restaurantId };
  } else if (actor.role === 'RIDER' && actor.riderId) {
    whereClause = { assignedRiderId: actor.riderId };
  } else if (actor.role === 'ADMIN') {
    whereClause = {};
  } else {
    throw new AppError(403, 'FORBIDDEN', 'Role is not authorized to query orders');
  }

  const latest = await prisma.order.findFirst({
    where: whereClause,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      customerId: true,
      restaurantId: true,
      assignedRiderId: true,
      status: true,
      paymentStatus: true,
      total: true,
      createdAt: true,
      updatedAt: true,
      assignment: {
        select: {
          riderId: true,
          assignedAt: true,
          deliveredAt: true,
        },
      },
      assignedRider: {
        select: {
          id: true,
          isOnline: true,
          lastLocationAt: true,
        },
      },
      dispatchOffers: {
        select: {
          status: true,
          createdAt: true,
          expiresAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      },
      items: {
        select: { quantity: true },
      },
    },
  });

  if (!latest) {
    throw new AppError(404, 'NOT_FOUND', 'No accessible orders found for this account');
  }
  return latest;
}

export interface OrderStatusToolResult {
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  item_count: number;
  assigned_rider_id: string | null;
  created_at: string;
  updated_at: string;
  assigned_at: string | null;
  delivered_at: string | null;
}

export interface RiderLocationToolResult {
  available: boolean;
  order_id: string;
  status: OrderStatus;
  rider_id: string | null;
  latitude: number | null;
  longitude: number | null;
  recorded_at: string | null;
  is_stale: boolean | null;
  distance_km: number | null;
  eta_minutes: number | null;
  eta_target: 'pickup' | 'delivery' | null;
  eta_note: 'straight-line estimate' | null;
  reason: string | null;
}

export interface OrderDelayToolResult {
  order_id: string;
  status: OrderStatus;
  evidence_sufficient: boolean;
  is_delayed: boolean | null;
  has_promised_delivery_time: false;
  measured_elapsed_minutes: number;
  minutes_since_last_status_change: number;
  minutes_to_assignment: number | null;
  estimated_remaining_minutes: number | null;
  estimated_total_minutes: number | null;
  reference_threshold_minutes: number;
  measured_over_reference_minutes: number | null;
  eta_note: string | null;
  note: string;
}

export interface DelayClassificationToolResult {
  order_id: string;
  status: OrderStatus;
  category: DelayCategory;
  evidence_sufficient: boolean;
  summary: string;
  evidence: Record<string, unknown>;
}

/**
 * Tool 1: Retrieves real order status and timestamps with strict JWT ownership enforcement.
 */
export async function getOrderStatusTool(
  actor: AuthenticatedUser,
  orderId?: string,
): Promise<OrderStatusToolResult> {
  const order = await resolveAuthorizedOrder(actor, orderId);
  const itemCount = order.items.reduce((sum, i) => sum + i.quantity, 0);

  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    total: Number(order.total),
    item_count: itemCount,
    assigned_rider_id: order.assignedRiderId ?? order.assignment?.riderId ?? null,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
    assigned_at: order.assignment?.assignedAt ? order.assignment.assignedAt.toISOString() : null,
    delivered_at: order.assignment?.deliveredAt ? order.assignment.deliveredAt.toISOString() : null,
  };
}

/**
 * Tool 2: Retrieves latest actual rider coordinates (Redis GEO -> DB fallback).
 * Returns available: false and null coordinates if missing or stale.
 */
export async function getRiderLocationTool(
  actor: AuthenticatedUser,
  orderId?: string,
): Promise<RiderLocationToolResult> {
  const order = await resolveAuthorizedOrder(actor, orderId);
  const tracking = await buildOrderTrackingPayload(order.id, { snapshot: true });

  if (!tracking || !tracking.assignment.rider_id) {
    return {
      available: false,
      order_id: order.id,
      status: order.status,
      rider_id: null,
      latitude: null,
      longitude: null,
      recorded_at: null,
      is_stale: null,
      distance_km: null,
      eta_minutes: null,
      eta_target: null,
      eta_note: null,
      reason: 'no_rider_assigned',
    };
  }

  if (!tracking.rider) {
    return {
      available: false,
      order_id: order.id,
      status: order.status,
      rider_id: tracking.assignment.rider_id,
      latitude: null,
      longitude: null,
      recorded_at: null,
      is_stale: null,
      distance_km: null,
      eta_minutes: null,
      eta_target: null,
      eta_note: null,
      reason: 'no_location_recorded',
    };
  }

  if (tracking.rider.is_stale) {
    return {
      available: false,
      order_id: order.id,
      status: order.status,
      rider_id: tracking.rider.id,
      latitude: null,
      longitude: null,
      recorded_at: tracking.rider.recorded_at,
      is_stale: true,
      distance_km: null,
      eta_minutes: null,
      eta_target: null,
      eta_note: null,
      reason: `location_stale_over_${env.RIDER_OFFLINE_SECONDS}s`,
    };
  }

  return {
    available: true,
    order_id: order.id,
    status: order.status,
    rider_id: tracking.rider.id,
    latitude: tracking.rider.latitude,
    longitude: tracking.rider.longitude,
    recorded_at: tracking.rider.recorded_at,
    is_stale: false,
    distance_km: tracking.distance_km,
    eta_minutes: tracking.eta_minutes,
    eta_target: tracking.eta_target,
    eta_note: tracking.eta_note,
    reason: null,
  };
}

/**
 * Tool 3: Measures elapsed time from actual DB timestamps and compares strictly against
 * a documented reference threshold (never fabricates a promised delivery time).
 */
export async function calculateOrderDelayTool(
  actor: AuthenticatedUser,
  orderId?: string,
  now: Date = new Date(),
): Promise<OrderDelayToolResult> {
  const order = await resolveAuthorizedOrder(actor, orderId);
  const tracking = await buildOrderTrackingPayload(order.id, { snapshot: true, now });

  const endTime = order.assignment?.deliveredAt ?? now;
  const measuredElapsed = minutesBetween(order.createdAt, endTime);
  const minutesSinceUpdate = minutesBetween(order.updatedAt, now);
  const minutesToAssignment = order.assignment?.assignedAt
    ? minutesBetween(order.createdAt, order.assignment.assignedAt)
    : null;

  const estimatedRemaining =
    !isTerminalOrderStatus(order.status) && tracking?.eta_minutes !== null && tracking?.eta_minutes !== undefined
      ? tracking.eta_minutes
      : null;

  const estimatedTotal =
    estimatedRemaining !== null
      ? Number((measuredElapsed + estimatedRemaining).toFixed(2))
      : null;

  const reference = THRESHOLDS_MINUTES.TOTAL_REFERENCE;
  const totalForComparison = estimatedTotal ?? measuredElapsed;
  const overReference = Number((totalForComparison - reference).toFixed(2));

  // Distinguish insufficient evidence cleanly (e.g., cancelled or brand-new unassigned order).
  const isTerminalCancelled = order.status === 'CANCELLED';
  const hasStageEvidence =
    order.status === 'DELIVERED' ||
    measuredElapsed >= THRESHOLDS_MINUTES.TOTAL_REFERENCE ||
    (order.paymentStatus !== 'SUCCEEDED' && measuredElapsed >= THRESHOLDS_MINUTES.PAYMENT_WAIT) ||
    (order.status === 'ACCEPTED' && minutesSinceUpdate >= THRESHOLDS_MINUTES.RESTAURANT_PREP) ||
    ((order.status === 'READY' || order.status === 'AWAITING_DISPATCH') &&
      !order.assignedRiderId &&
      minutesSinceUpdate >= THRESHOLDS_MINUTES.DISPATCH_WAIT) ||
    estimatedRemaining !== null;

  if (isTerminalCancelled) {
    return {
      order_id: order.id,
      status: order.status,
      evidence_sufficient: false,
      is_delayed: null,
      has_promised_delivery_time: false,
      measured_elapsed_minutes: measuredElapsed,
      minutes_since_last_status_change: minutesSinceUpdate,
      minutes_to_assignment: minutesToAssignment,
      estimated_remaining_minutes: null,
      estimated_total_minutes: null,
      reference_threshold_minutes: reference,
      measured_over_reference_minutes: null,
      eta_note: null,
      note: 'Order is cancelled; no active delivery delay can be calculated.',
    };
  }

  const isDelayed = hasStageEvidence ? totalForComparison > reference : null;

  return {
    order_id: order.id,
    status: order.status,
    evidence_sufficient: hasStageEvidence,
    is_delayed: isDelayed,
    has_promised_delivery_time: false,
    measured_elapsed_minutes: measuredElapsed,
    minutes_since_last_status_change: minutesSinceUpdate,
    minutes_to_assignment: minutesToAssignment,
    estimated_remaining_minutes: estimatedRemaining,
    estimated_total_minutes: estimatedTotal,
    reference_threshold_minutes: reference,
    measured_over_reference_minutes: overReference > 0 ? overReference : 0,
    eta_note: estimatedRemaining !== null ? 'straight-line estimate from fresh rider coordinates' : null,
    note: 'No promised delivery time is stored; elapsed time is measured from real database timestamps and compared only against a configurable operational reference threshold.',
  };
}

/**
 * Tool 4: Classifies delay reason strictly from available PostgreSQL + Redis evidence.
 * Returns INSUFFICIENT_EVIDENCE instead of guessing when evidence is lacking.
 */
export async function classifyDelayReasonTool(
  actor: AuthenticatedUser,
  orderId?: string,
  now: Date = new Date(),
): Promise<DelayClassificationToolResult> {
  const order = await resolveAuthorizedOrder(actor, orderId);
  const tracking = await buildOrderTrackingPayload(order.id, { snapshot: true, now });

  const elapsedMinutes = minutesBetween(order.createdAt, order.assignment?.deliveredAt ?? now);
  const minutesInCurrentStatus = minutesBetween(order.updatedAt, now);

  const expiredOfferCount = order.dispatchOffers.filter((o) => o.status === 'EXPIRED').length;
  const totalOfferCount = order.dispatchOffers.length;

  // 1. Payment delay
  if (order.paymentStatus !== 'SUCCEEDED' && !isTerminalOrderStatus(order.status)) {
    const delayed = elapsedMinutes >= THRESHOLDS_MINUTES.PAYMENT_WAIT;
    return {
      order_id: order.id,
      status: order.status,
      category: delayed ? 'PAYMENT_DELAY' : 'INSUFFICIENT_EVIDENCE',
      evidence_sufficient: delayed,
      summary: delayed
        ? `Order payment is still ${order.paymentStatus} after ${elapsedMinutes} minutes.`
        : `Payment is ${order.paymentStatus}, and only ${elapsedMinutes} minutes have elapsed; insufficient evidence of delay.`,
      evidence: {
        payment_status: order.paymentStatus,
        elapsed_minutes: elapsedMinutes,
        payment_wait_threshold_minutes: THRESHOLDS_MINUTES.PAYMENT_WAIT,
      },
    };
  }

  // 2. Rider assignment delay
  if (
    (order.status === 'READY' || order.status === 'AWAITING_DISPATCH') &&
    !order.assignedRiderId
  ) {
    const delayed =
      order.status === 'AWAITING_DISPATCH' ||
      expiredOfferCount > 0 ||
      minutesInCurrentStatus >= THRESHOLDS_MINUTES.DISPATCH_WAIT;
    return {
      order_id: order.id,
      status: order.status,
      category: delayed ? 'RIDER_ASSIGNMENT_DELAY' : 'NO_DELAY_DETECTED',
      evidence_sufficient: true,
      summary: delayed
        ? `Order is ${order.status} with no assigned rider (${totalOfferCount} offer attempts, ${expiredOfferCount} expired).`
        : 'Order is ready and awaiting initial rider assignment within normal time.',
      evidence: {
        order_status: order.status,
        minutes_in_status: minutesInCurrentStatus,
        dispatch_offer_attempts: totalOfferCount,
        expired_offers: expiredOfferCount,
        dispatch_wait_threshold_minutes: THRESHOLDS_MINUTES.DISPATCH_WAIT,
      },
    };
  }

  // 3. Location update delay (assigned rider with missing or stale coordinates)
  if (
    !isTerminalOrderStatus(order.status) &&
    order.assignedRiderId &&
    (!tracking?.rider || tracking.rider.is_stale)
  ) {
    return {
      order_id: order.id,
      status: order.status,
      category: 'LOCATION_UPDATE_DELAY',
      evidence_sufficient: true,
      summary: tracking?.rider
        ? `Assigned rider location is stale (last recorded at ${tracking.rider.recorded_at}).`
        : 'A rider is assigned, but no location coordinates have been recorded yet.',
      evidence: {
        assigned_rider_id: order.assignedRiderId,
        rider_is_online: order.assignedRider?.isOnline ?? null,
        last_location_at: tracking?.rider?.recorded_at ?? null,
        offline_threshold_seconds: env.RIDER_OFFLINE_SECONDS,
      },
    };
  }

  // 4. Restaurant preparation delay
  if (order.status === 'ACCEPTED') {
    const delayed = minutesInCurrentStatus >= THRESHOLDS_MINUTES.RESTAURANT_PREP;
    return {
      order_id: order.id,
      status: order.status,
      category: delayed ? 'RESTAURANT_PREPARATION_DELAY' : 'NO_DELAY_DETECTED',
      evidence_sufficient: true,
      summary: delayed
        ? `Order has been in ACCEPTED status for ${minutesInCurrentStatus} minutes (reference prep window: ${THRESHOLDS_MINUTES.RESTAURANT_PREP} min).`
        : `Order is being prepared (${minutesInCurrentStatus} minutes in ACCEPTED status).`,
      evidence: {
        order_status: order.status,
        minutes_in_status: minutesInCurrentStatus,
        prep_threshold_minutes: THRESHOLDS_MINUTES.RESTAURANT_PREP,
        updated_at: order.updatedAt.toISOString(),
      },
    };
  }

  // 5. Rider travel delay
  if (order.status === 'PICKED_UP' && tracking?.rider && !tracking.rider.is_stale) {
    const estimatedTotal =
      tracking.eta_minutes !== null ? elapsedMinutes + tracking.eta_minutes : elapsedMinutes;
    const delayed = estimatedTotal > THRESHOLDS_MINUTES.TOTAL_REFERENCE;
    return {
      order_id: order.id,
      status: order.status,
      category: delayed ? 'RIDER_TRAVEL_DELAY' : 'NO_DELAY_DETECTED',
      evidence_sufficient: true,
      summary: delayed
        ? `Order is picked up and estimated total time (${estimatedTotal.toFixed(1)} min, straight-line estimate) exceeds the ${THRESHOLDS_MINUTES.TOTAL_REFERENCE}-minute reference threshold.`
        : `Rider is en route with a straight-line ETA of ${tracking.eta_minutes ?? 'unknown'} minutes.`,
      evidence: {
        order_status: order.status,
        distance_km: tracking.distance_km,
        eta_minutes: tracking.eta_minutes,
        eta_note: tracking.eta_note,
        rider_recorded_at: tracking.rider.recorded_at,
        elapsed_minutes: elapsedMinutes,
        total_reference_minutes: THRESHOLDS_MINUTES.TOTAL_REFERENCE,
      },
    };
  }

  // 6. Terminal or insufficient evidence — never invent a delay reason
  return {
    order_id: order.id,
    status: order.status,
    category: 'INSUFFICIENT_EVIDENCE',
    evidence_sufficient: false,
    summary: isTerminalOrderStatus(order.status)
      ? `Order is already ${order.status}; no active delay reason applies.`
      : 'There is not enough operational evidence yet to classify a delay reason.',
    evidence: {
      order_status: order.status,
      payment_status: order.paymentStatus,
      elapsed_minutes: elapsedMinutes,
      minutes_in_status: minutesInCurrentStatus,
    },
  };
}

/**
 * Strict allowlist dispatcher for Gemini function/tool calls.
 * Rejects any unrecognized tool name and validates parameters via Zod.
 */
export async function executeAuthorizedSupportTool(
  actor: AuthenticatedUser,
  toolName: string,
  rawArgs: unknown,
  fallbackOrderId?: string,
): Promise<{ tool: SupportToolName; result: unknown }> {
  if (!SUPPORT_TOOL_NAMES.includes(toolName as SupportToolName)) {
    throw new AppError(400, 'VALIDATION_ERROR', `Unsupported support tool: ${toolName}`);
  }

  const parsedArgs = supportToolParamsSchema.safeParse(rawArgs ?? {});
  const orderId =
    parsedArgs.success && parsedArgs.data.orderId
      ? parsedArgs.data.orderId
      : fallbackOrderId;

  // Never allow the model to switch away from an explicitly authorized caller order_id
  if (fallbackOrderId && orderId && orderId !== fallbackOrderId) {
    throw new AppError(403, 'FORBIDDEN', 'Tool call attempted to access a different order');
  }

  switch (toolName as SupportToolName) {
    case 'getOrderStatus':
      return { tool: 'getOrderStatus', result: await getOrderStatusTool(actor, orderId) };
    case 'getRiderLocation':
      return { tool: 'getRiderLocation', result: await getRiderLocationTool(actor, orderId) };
    case 'calculateOrderDelay':
      return { tool: 'calculateOrderDelay', result: await calculateOrderDelayTool(actor, orderId) };
    case 'classifyDelayReason':
      return { tool: 'classifyDelayReason', result: await classifyDelayReasonTool(actor, orderId) };
  }
}
