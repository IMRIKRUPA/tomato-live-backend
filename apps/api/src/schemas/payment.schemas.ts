import { z } from 'zod';

export const SUPPORTED_PAYMENT_EVENTS = [
  'payment.succeeded',
  'payment.failed',
] as const;

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1, 'Event id is required').max(200),
  type: z.enum(SUPPORTED_PAYMENT_EVENTS, {
    errorMap: () => ({ message: 'Unsupported payment webhook event type' }),
  }),
  data: z.object({
    order_id: z.string().uuid('order_id must be a valid UUID'),
    amount: z.number().finite('amount must be a finite number').nonnegative('amount must be >= 0'),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookSchema>;
