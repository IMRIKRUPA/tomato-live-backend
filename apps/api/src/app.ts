import cors from 'cors';
import express, { Express } from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { errorHandler } from './middleware/errorHandler';
import { notFoundHandler } from './middleware/notFoundHandler';
import { adminRouter } from './routes/admin.routes';
import { authRouter } from './routes/auth.routes';
import { docsRouter } from './routes/docs.routes';
import { evalRouter } from './routes/eval.routes';
import { healthRouter } from './routes/health.routes';
import { orderRouter } from './routes/order.routes';
import { paymentRouter } from './routes/payment.routes';
import { riderRouter } from './routes/rider.routes';
import { supportRouter } from './routes/support.routes';

export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());

  const allowedOrigins = env.CORS_ORIGIN
    ? env.CORS_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean)
    : [];

  app.use(
    cors({
      origin: allowedOrigins.length > 0 ? allowedOrigins : true,
      credentials: true,
    }),
  );

  // Mount payment webhook BEFORE express.json() so HMAC verifies exact raw bytes.
  app.use('/api/payments', paymentRouter);

  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter);
  app.use('/docs', docsRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/orders', orderRouter);
  app.use('/api/riders', riderRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/eval', evalRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
