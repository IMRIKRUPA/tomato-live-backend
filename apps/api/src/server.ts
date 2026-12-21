import http from 'node:http';
import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { closeAllTrackingStreams } from './controllers/tracking.controller';
import { disconnectPrisma } from './db/prisma';
import { disconnectRedisClient } from './db/redis';
import { defaultTrackingBus } from './events/tracking.bus';
import { closeDispatchPublisher } from './queues/dispatch.publisher';

const app = createApp();
const server = http.createServer(app);

server.listen(env.PORT, () => {
  logger.info(
    { port: env.PORT, env: env.NODE_ENV },
    'Tomato Live API server started',
  );
});

function shutdown(signal: string): void {
  logger.info({ signal }, 'Shutting down API server');
  void closeAllTrackingStreams();
  server.close(async (err) => {
    if (err) {
      logger.error({ err }, 'Error while closing HTTP server');
      process.exit(1);
    }
    try {
      await Promise.all([
        closeDispatchPublisher(),
        defaultTrackingBus.close(),
        disconnectPrisma(),
        disconnectRedisClient(),
      ]);
    } catch (cleanupErr) {
      logger.error({ err: cleanupErr }, 'Error while disconnecting Prisma/Redis');
    }
    logger.info('API server stopped cleanly');
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
