import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { closeAllTrackingStreams } from './controllers/tracking.controller';
import { disconnectPrisma } from './db/prisma';
import { disconnectRedisClient } from './db/redis';
import { defaultTrackingBus } from './events/tracking.bus';
import { closeDispatchPublisher } from './queues/dispatch.publisher';

export interface ApiServerHandle {
  server: http.Server;
  port: number;
  close: (options?: { disconnectSharedResources?: boolean }) => Promise<void>;
}

/**
 * Starts the Express HTTP API server on the given host/port (defaults to 0.0.0.0:PORT
 * so Render and other container hosts detect the open port reliably).
 */
export async function startApiServer(options?: {
  port?: number;
  host?: string;
}): Promise<ApiServerHandle> {
  const port = options?.port ?? env.PORT;
  const host = options?.host ?? '0.0.0.0';

  const app = createApp();
  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address() as AddressInfo | null;
  const boundPort = address?.port ?? port;

  logger.info(
    { port: boundPort, host, env: env.NODE_ENV },
    'Tomato Live API server started',
  );

  let closePromise: Promise<void> | null = null;

  const close = (closeOptions?: { disconnectSharedResources?: boolean }): Promise<void> => {
    if (closePromise) return closePromise;
    const disconnectShared = closeOptions?.disconnectSharedResources ?? true;

    closePromise = (async () => {
      await closeAllTrackingStreams();

      await new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });

      const cleanupTasks: Array<Promise<unknown>> = [
        closeDispatchPublisher(),
        defaultTrackingBus.close(),
      ];
      if (disconnectShared) {
        cleanupTasks.push(disconnectPrisma(), disconnectRedisClient());
      }

      const results = await Promise.allSettled(cleanupTasks);
      for (const result of results) {
        if (result.status === 'rejected') {
          logger.error({ err: result.reason }, 'Error while closing API resources');
        }
      }

      logger.info('API server stopped cleanly');
    })();

    return closePromise;
  };

  return {
    server,
    port: boundPort,
    close,
  };
}

export async function closeApiSharedResources(): Promise<void> {
  await Promise.allSettled([disconnectRedisClient(), disconnectPrisma()]);
}

if (require.main === module) {
  let shuttingDown = false;
  let apiHandle: ApiServerHandle | null = null;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down API server');
    try {
      await apiHandle?.close({ disconnectSharedResources: true });
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error while shutting down API server');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  startApiServer().then(
    (handle) => {
      apiHandle = handle;
    },
    (err) => {
      logger.error({ err }, 'API server failed to start');
      process.exit(1);
    },
  );
}
