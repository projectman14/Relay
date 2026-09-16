import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { admitAuthRateLimit } from './auth-rate-limiter.js';

/**
 * Real-Redis tests for the distributed authentication rate limiter
 * (ADR-011). Redis logical DB 9 — distinct from every other
 * Redis-integration test file in this repo.
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

let client: Redis;

beforeAll(() => {
  client = new Redis(withLogicalDb(REDIS_URL, 9), { lazyConnect: true });
});

afterAll(() => {
  client.disconnect();
});

afterEach(async () => {
  await client.flushdb();
});

describe('admitAuthRateLimit', () => {
  it('admits requests within the burst capacity', async () => {
    const now = new Date();
    for (let i = 0; i < 5; i++) {
      const result = await admitAuthRateLimit(client, {
        identifier: 'ip:127.0.0.1',
        ratePerSecond: 10,
        burstCapacity: 5,
        now,
        bucketTtlSeconds: 3600,
      });
      expect(result.allowed).toBe(true);
    }
  });

  it('rejects once the bucket is exhausted', async () => {
    const now = new Date();
    for (let i = 0; i < 5; i++) {
      await admitAuthRateLimit(client, {
        identifier: 'ip:127.0.0.1',
        ratePerSecond: 10,
        burstCapacity: 5,
        now,
        bucketTtlSeconds: 3600,
      });
    }

    const rejected = await admitAuthRateLimit(client, {
      identifier: 'ip:127.0.0.1',
      ratePerSecond: 10,
      burstCapacity: 5,
      now,
      bucketTtlSeconds: 3600,
    });
    expect(rejected.allowed).toBe(false);
    expect(rejected.retryAfterMs).toBeGreaterThan(0);
  });

  it('isolates buckets per identifier — one exhausted identifier does not block another', async () => {
    const now = new Date();
    for (let i = 0; i < 5; i++) {
      await admitAuthRateLimit(client, {
        identifier: 'ip:1.1.1.1',
        ratePerSecond: 10,
        burstCapacity: 5,
        now,
        bucketTtlSeconds: 3600,
      });
    }
    expect(
      (
        await admitAuthRateLimit(client, {
          identifier: 'ip:1.1.1.1',
          ratePerSecond: 10,
          burstCapacity: 5,
          now,
          bucketTtlSeconds: 3600,
        })
      ).allowed,
    ).toBe(false);

    // A different identifier (e.g. a different client IP, or a different
    // key-prefix dimension) is completely unaffected.
    const other = await admitAuthRateLimit(client, {
      identifier: 'ip:2.2.2.2',
      ratePerSecond: 10,
      burstCapacity: 5,
      now,
      bucketTtlSeconds: 3600,
    });
    expect(other.allowed).toBe(true);

    const prefixBucket = await admitAuthRateLimit(client, {
      identifier: 'prefix:abc123',
      ratePerSecond: 10,
      burstCapacity: 5,
      now,
      bucketTtlSeconds: 3600,
    });
    expect(prefixBucket.allowed).toBe(true);
  });

  it('refills over time at the configured rate', async () => {
    const now = new Date();
    for (let i = 0; i < 5; i++) {
      await admitAuthRateLimit(client, {
        identifier: 'ip:127.0.0.1',
        ratePerSecond: 10,
        burstCapacity: 5,
        now,
        bucketTtlSeconds: 3600,
      });
    }
    expect(
      (
        await admitAuthRateLimit(client, {
          identifier: 'ip:127.0.0.1',
          ratePerSecond: 10,
          burstCapacity: 5,
          now,
          bucketTtlSeconds: 3600,
        })
      ).allowed,
    ).toBe(false);

    const later = new Date(now.getTime() + 500);
    const result = await admitAuthRateLimit(client, {
      identifier: 'ip:127.0.0.1',
      ratePerSecond: 10,
      burstCapacity: 5,
      now: later,
      bucketTtlSeconds: 3600,
    });
    expect(result.allowed).toBe(true);
  });

  it('multiple concurrent instances hitting the same identifier collectively respect the limit (real race)', async () => {
    const now = new Date();
    const capacity = 10;
    const attempts = 40;

    const results = await Promise.all(
      Array.from({ length: attempts }, () =>
        admitAuthRateLimit(client, {
          identifier: 'ip:race-test',
          ratePerSecond: 5,
          burstCapacity: capacity,
          now,
          bucketTtlSeconds: 3600,
        }),
      ),
    );

    expect(results.filter((r) => r.allowed).length).toBe(capacity);
  });
});
