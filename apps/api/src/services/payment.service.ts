import { AppError } from '@tomato-live/shared';
import { env } from '../config/env';
import { logger } from '../config/logger';
import {
  processPaymentWebhookAtomic,
  ProcessedPaymentWebhookResult,
} from '../repositories/payment.repository';
import { paymentWebhookSchema } from '../schemas/payment.schemas';
import { verifyWebhookSignature } from '../utils/webhook-signature';

export async function handlePaymentWebhook(params: {
  rawBody: Buffer;
  signatureHeader: string | undefined;
}): Promise<ProcessedPaymentWebhookResult> {
  // 1. Verify HMAC-SHA256 over exact raw bytes BEFORE parsing JSON
  verifyWebhookSignature({
    headerValue: params.signatureHeader,
    rawBody: params.rawBody,
    secret: env.WEBHOOK_SECRET,
    toleranceSeconds: env.WEBHOOK_TOLERANCE_SECONDS,
  });

  // 2. Parse raw JSON strictly after signature verification succeeds
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(params.rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', 'Malformed JSON in webhook request body');
  }

  // 3. Validate webhook schema (event id, supported type, UUID order_id, valid amount)
  const payload = paymentWebhookSchema.parse(parsedJson);

  // 4. Atomically verify amount, guard replay, record PaymentEvent, and update Order
  const result = await processPaymentWebhookAtomic(payload);

  // Log safe metadata only — NEVER log webhook secrets or signature headers
  logger.info(
    {
      eventId: result.eventId,
      orderId: result.orderId,
      eventType: result.eventType,
      paymentStatus: result.paymentStatus,
    },
    'Processed verified payment webhook event',
  );

  return result;
}
