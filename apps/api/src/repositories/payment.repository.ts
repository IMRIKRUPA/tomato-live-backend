import { AppError, OrderStatus, PaymentStatus, Prisma } from '@tomato-live/shared';
import { prisma } from '../db/prisma';
import { PaymentWebhookPayload } from '../schemas/payment.schemas';

export interface ProcessedPaymentWebhookResult {
  eventId: string;
  orderId: string;
  eventType: PaymentWebhookPayload['type'];
  paymentStatus: PaymentStatus;
  processedAt: string;
}

/**
 * Atomically records PaymentEvent and updates Order.paymentStatus inside one
 * PostgreSQL transaction with row-level locking on the order.
 *
 * Guarantees:
 * - Same providerEventId is never processed twice (UNIQUE constraint + replay check).
 * - Amount must match order.total exactly using Decimal arithmetic.
 * - Mismatched amount or invalid order rolls back without creating PaymentEvent.
 */
export async function processPaymentWebhookAtomic(
  payload: PaymentWebhookPayload,
): Promise<ProcessedPaymentWebhookResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      // 1. Lock order row first (consistent global lock ordering)
      const lockedOrders = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          payment_status: PaymentStatus;
          total: Prisma.Decimal;
        }>
      >`
        SELECT "id", "status", "payment_status", "total"
        FROM "orders"
        WHERE "id" = ${payload.data.order_id}
        FOR UPDATE
      `;

      if (lockedOrders.length === 0) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found');
      }
      const order = lockedOrders[0];

      // 2. Reject replayed event IDs before any state mutation
      const existingEvent = await tx.paymentEvent.findUnique({
        where: { providerEventId: payload.id },
        select: { id: true },
      });
      if (existingEvent) {
        throw new AppError(409, 'REPLAY_DETECTED', 'Payment webhook event has already been processed');
      }

      // 3. Verify webhook amount exactly matches trusted server-side order total
      const incomingAmount = new Prisma.Decimal(payload.data.amount);
      const orderTotal = new Prisma.Decimal(order.total);
      if (!incomingAmount.equals(orderTotal)) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Payment webhook amount does not match order total',
        );
      }

      // 4. Prevent conflicting duplicate payment success for an already-paid order
      let nextPaymentStatus: PaymentStatus = order.payment_status;
      if (payload.type === 'payment.succeeded') {
        if (order.payment_status === 'SUCCEEDED') {
          throw new AppError(409, 'CONFLICT', 'Order payment has already succeeded');
        }
        nextPaymentStatus = 'SUCCEEDED';
      } else if (payload.type === 'payment.failed') {
        // Never downgrade a succeeded payment back to failed
        if (order.payment_status === 'PENDING') {
          nextPaymentStatus = 'FAILED';
        }
      }

      // 5. Insert PaymentEvent and update Order atomically
      const paymentEvent = await tx.paymentEvent.create({
        data: {
          providerEventId: payload.id,
          orderId: order.id,
          eventType: payload.type,
        },
        select: {
          providerEventId: true,
          processedAt: true,
        },
      });

      if (nextPaymentStatus !== order.payment_status) {
        await tx.order.update({
          where: { id: order.id },
          data: { paymentStatus: nextPaymentStatus },
        });
      }

      return {
        eventId: paymentEvent.providerEventId,
        orderId: order.id,
        eventType: payload.type,
        paymentStatus: nextPaymentStatus,
        processedAt: paymentEvent.processedAt.toISOString(),
      };
    });
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    // Concurrent duplicate event IDs collide on UNIQUE(provider_event_id)
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AppError(409, 'REPLAY_DETECTED', 'Payment webhook event has already been processed');
    }
    throw err;
  }
}
