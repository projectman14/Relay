import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { admitDestinationRateLimit } from './destination-rate-limiter.js';

/**
 * Real-Redis tests for the distributed token-bucket rate limiter
 * (docs/04-DELIVERY-ENGINE.md "Rate limiting"). Redis logical DB 5.
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

let client: Redis;

beforeAll(() => {
  client = new Redis(withLogicalDb(REDIS_URL, 5), { lazyConnect: true });
});

afterAll(() => {
  client.disconnect();
});

afterEach(async () => {
  await client.flushdb();
});

describe('admitDestinationRateLimit', () => {
  it('admits requests while tokens are available (starts full at capacity)', async () => {
    const now = new Date();
    for (let i = 0; i < 5; i++) {
      const result = await admitDestinationRateLimit(client, {
        destinationId: 'd1',
        ratePerSecond: 10,
        burstCapacity: 5,
        now,
        bucketTtlSeconds: 3600,
      });
      expect(result.allowed).toBe(true);
    }
  });

  it('rejects once the bucket is exhausted, with a precise retryAfterMs', async () => {
    const now = new Date();
    for (let i = 0; i < 5; i++) {
      await admitDestinationRateLimit(client, {
        destinationId: 'd1',
        ratePerSecond: 10,
        burstCapacity: 5,
        now,
        bucketTtlSeconds: 3600,
      });
    }

    const rejected = await admitDestinationRateLimit(client, {
      destinationId: 'd1',
      ratePerSecond: 10,
      burstCapacity: 5,
      now,
      bucketTtlSeconds: 3600,
    });

    expect(rejected.allowed).toBe(false);
    // Deficit is 1 full token at rate 10/s -> 100ms.
    expect(rejected.retryAfterMs).toBe(100);
  });

  it('refills tokens over time at the configured rate', async () => {
    const now = new Date();
    for (let i = 0; i < 5; i++) {
      await admitDestinationRateLimit(client, {
        destinationId: 'd1',
        ratePerSecond: 10,
        burstCapacity: 5,
        now,
        bucketTtlSeconds: 3600,
      });
    }
    expect(
      (
        await admitDestinationRateLimit(client, {
          destinationId: 'd1',
          ratePerSecond: 10,
          burstCapacity: 5,
          now,
          bucketTtlSeconds: 3600,
        })
      ).allowed,
    ).toBe(false);

    // 500ms later at 10/s -> 5 tokens refilled (capped at capacity 5).
    const later = new Date(now.getTime() + 500);
    const result = await admitDestinationRateLimit(client, {
      destinationId: 'd1',
      ratePerSecond: 10,
      burstCapacity: 5,
      now: later,
      bucketTtlSeconds: 3600,
    });
    expect(result.allowed).toBe(true);
  });

  it('never allows burst beyond the configured capacity', async () => {
    const now = new Date();
    // Let a huge amount of time pass with no prior calls — a fresh bucket
    // starts at capacity, not accumulating unboundedly from "since epoch".
    const results: boolean[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await admitDestinationRateLimit(client, {
        destinationId: 'd1',
        ratePerSecond: 1,
        burstCapacity: 3,
        now,
        bucketTtlSeconds: 3600,
      });
      results.push(r.allowed);
    }
    expect(results.filter(Boolean)).toHaveLength(3);
  });

  it('isolates rate-limit state per destination', async () => {
    const now = new Date();
    for (let i = 0; i < 3; i++) {
      await admitDestinationRateLimit(client, {
        destinationId: 'a',
        ratePerSecond: 1,
        burstCapacity: 3,
        now,
        bucketTtlSeconds: 3600,
      });
    }
    const other = await admitDestinationRateLimit(client, {
      destinationId: 'b',
      ratePerSecond: 1,
      burstCapacity: 3,
      now,
      bucketTtlSeconds: 3600,
    });
    expect(other.allowed).toBe(true);
  });

  it('concurrent workers collectively respect the limit (real race)', async () => {
    const now = new Date();
    const capacity = 10;
    const attempts = 40;

    const results = await Promise.all(
      Array.from({ length: attempts }, () =>
        admitDestinationRateLimit(client, {
          destinationId: 'race-dest',
          ratePerSecond: 5,
          burstCapacity: capacity,
          now,
          bucketTtlSeconds: 3600,
        }),
      ),
    );

    const admitted = results.filter((r) => r.allowed).length;
    expect(admitted).toBe(capacity);
  });
});
