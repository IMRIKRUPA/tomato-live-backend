import Redis, { RedisOptions } from 'ioredis';

const DEFAULT_REDIS_URL = 'redis://localhost:6379';

let sharedClient: Redis | null = null;

export function createRedisClient(
  url?: string,
  extraOptions: RedisOptions = {},
): Redis {
  const redisUrl = url ?? (process.env.REDIS_URL?.trim() || DEFAULT_REDIS_URL);
  const options: RedisOptions = {
    enableReadyCheck: true,
    ...extraOptions,
  };

  if (redisUrl.startsWith('rediss://')) {
    options.tls = options.tls ?? {};
  }

  return new Redis(redisUrl, options);
}

/**
 * Returns a shared Redis client lazily created on first call.
 */
export function getRedisClient(): Redis {
  if (!sharedClient) {
    sharedClient = createRedisClient();
  }
  return sharedClient;
}

export async function disconnectRedisClient(): Promise<void> {
  if (sharedClient) {
    const client = sharedClient;
    sharedClient = null;
    if (client.status !== 'end') {
      await client.quit();
    }
  }
}

export { Redis };
