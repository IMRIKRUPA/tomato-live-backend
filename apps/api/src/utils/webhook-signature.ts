import crypto from 'node:crypto';
import { AppError } from '@tomato-live/shared';

export interface ParsedWebhookSignature {
  timestamp: number;
  signatureHex: string;
}

/**
 * Parses X-Signature header in strict format: t=<unix seconds>,v1=<hex HMAC-SHA256>
 */
export function parseWebhookSignatureHeader(headerValue: string | undefined): ParsedWebhookSignature {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, 'SIGNATURE_INVALID', 'Missing X-Signature header');
  }

  const parts = headerValue.split(',').map((part) => part.trim()).filter(Boolean);
  let timestampStr: string | undefined;
  let signatureHex: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) {
      throw new AppError(401, 'SIGNATURE_INVALID', 'Malformed X-Signature header');
    }
    const key = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();

    if (key === 't') {
      if (timestampStr !== undefined) {
        throw new AppError(401, 'SIGNATURE_INVALID', 'Duplicate timestamp in X-Signature header');
      }
      timestampStr = value;
    } else if (key === 'v1') {
      if (signatureHex !== undefined) {
        throw new AppError(401, 'SIGNATURE_INVALID', 'Duplicate v1 signature in X-Signature header');
      }
      signatureHex = value;
    }
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr)) {
    throw new AppError(401, 'SIGNATURE_INVALID', 'Invalid or missing timestamp in X-Signature header');
  }
  if (!signatureHex || !/^[a-fA-F0-9]{64}$/.test(signatureHex)) {
    throw new AppError(401, 'SIGNATURE_INVALID', 'Invalid or missing v1 signature in X-Signature header');
  }

  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new AppError(401, 'SIGNATURE_INVALID', 'Invalid unix timestamp in X-Signature header');
  }

  return {
    timestamp,
    signatureHex: signatureHex.toLowerCase(),
  };
}

/**
 * Computes hex HMAC-SHA256("<timestamp>.<rawBody>", secret) over exact raw bytes.
 */
export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`, 'utf8')
    .update(rawBody)
    .digest('hex');
}

/**
 * Verifies X-Signature header against exact raw request body using timing-safe comparison
 * and enforces configurable timestamp tolerance to block stale/replayed requests.
 */
export function verifyWebhookSignature(params: {
  headerValue: string | undefined;
  rawBody: Buffer;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): ParsedWebhookSignature {
  if (!params.secret || params.secret.trim().length === 0) {
    throw new AppError(
      500,
      'INTERNAL_ERROR',
      'WEBHOOK_SECRET is not configured on the server',
      undefined,
      false,
    );
  }

  const parsed = parseWebhookSignatureHeader(params.headerValue);
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (Math.abs(nowSeconds - parsed.timestamp) > params.toleranceSeconds) {
    throw new AppError(401, 'TIMESTAMP_EXPIRED', 'Webhook signature timestamp is outside allowed tolerance');
  }

  const expectedHex = computeWebhookSignature(params.secret, parsed.timestamp, params.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.signatureHex, 'hex');

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    throw new AppError(401, 'SIGNATURE_INVALID', 'Invalid webhook signature');
  }

  return parsed;
}
