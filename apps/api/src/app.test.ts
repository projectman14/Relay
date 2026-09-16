import { describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import type { Env } from './env.js';

const testEnv: Env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent' as Env['LOG_LEVEL'],
  API_HOST: '127.0.0.1',
  API_PORT: 0,
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  REDIS_URL: 'redis://localhost:6379',
  ENCRYPTION_KEY: 'test-key',
  INGEST_MAX_BODY_BYTES: 1024 * 1024,
  TRUST_PROXY: false,
  AUTH_RATE_LIMIT_PER_SECOND: 5,
  AUTH_RATE_LIMIT_BURST_MULTIPLIER: 10,
  AUTH_RATE_LIMIT_BUCKET_TTL_SECONDS: 300,
  WS_HEARTBEAT_INTERVAL_MS: 30_000,
  WS_AUTH_TIMEOUT_MS: 5_000,
  WS_MAX_CONNECTIONS_PER_PROJECT: 50,
  WS_MAX_TOTAL_CONNECTIONS: 500,
  WS_MAX_BUFFERED_BYTES: 1024 * 1024,
  WS_MAX_MESSAGE_BYTES: 4096,
};

describe('GET /healthz', () => {
  it('returns ok without touching dependencies', async () => {
    const db = { pool: {} } as never;
    const redis = {} as never;

    const app = await buildApp({ env: testEnv, db, redis });
    const response = await app.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });

    await app.close();
  });
});

// /readyz exercises real PostgreSQL/Redis connectivity and is covered by
// integration tests once those dependencies are available in CI, per
// docs/07-TESTING.md (infrastructure semantics belong in integration tests,
// not unit tests with mocked infrastructure).
