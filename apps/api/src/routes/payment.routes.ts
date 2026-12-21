import express, { Router } from 'express';
import { paymentWebhookController } from '../controllers/payment.controller';

export const paymentRouter = Router();

// Parse exact raw body bytes BEFORE signature verification (never re-serialize JSON).
paymentRouter.post(
  '/webhook',
  express.raw({
    type: ['application/json', 'application/*+json'],
    limit: '1mb',
  }),
  paymentWebhookController,
);
