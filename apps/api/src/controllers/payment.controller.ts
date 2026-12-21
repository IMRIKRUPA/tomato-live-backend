import { NextFunction, Request, Response } from 'express';
import { AppError } from '@tomato-live/shared';
import { handlePaymentWebhook } from '../services/payment.service';

export async function paymentWebhookController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!Buffer.isBuffer(req.body)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Expected raw JSON request body for webhook verification',
      );
    }

    const signatureHeader = req.header('X-Signature');
    const result = await handlePaymentWebhook({
      rawBody: req.body,
      signatureHeader,
    });

    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}
