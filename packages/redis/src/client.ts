import { Redis, type RedisOptions } from 'ioredis';

export interface RelayRedisConfig {
  /** e.g. redis://localhost:6379 */
  url: string;
}

/**
 * Creates a lazily-connecting Redis client with retry/backoff suitable for
 * a coordination/scheduling store that must be reconstructable from
 * PostgreSQL (ADR-002). Callers own the connection lifecycle via
 * `connectRedis` / `disconnectRedis`.
 */
export function createRedisClient(config: RelayRedisConfig): Redis {
  const options: RedisOptions = {
    lazyConnect: true,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    retryStrategy(attempt: number) {
      return Math.min(attempt * 200, 2000);
    },
  };

  return new Redis(config.url, options);
}

export async function connectRedis(client: Redis): Promise<void> {
  if (client.status === 'ready' || client.status === 'connecting') {
    return;
  }
  await client.connect();
}

export function disconnectRedis(client: Redis): void {
  if (client.status === 'end') {
    return;
  }
  client.disconnect();
}

export async function pingRedis(client: Redis): Promise<boolean> {
  try {
    const reply = await client.ping();
    return reply === 'PONG';
  } catch {
    return false;
  }
}
