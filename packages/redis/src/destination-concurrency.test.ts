import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  acquireDestinationSlot,
  getDestinationSlotCount,
  releaseDestinationSlot,
} from './destination-concurrency.js';
import { destinationConcurrencyKey } from './keys.js';

/**
 * Real-Redis tests for distributed per-destination concurrency limiting
 * (docs/04-DELIVERY-ENGINE.md "Destination concurrency"). Uses Redis
 * logical DB 2 — distinct from other Redis-integration test files in this
 * repo (scheduler.test.ts: 0).
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

let client: Redis;

beforeAll(() => {
  client = new Redis(withLogicalDb(REDIS_URL, 2), { lazyConnect: true });
});

afterAll(() => {
  client.disconnect();
});

afterEach(async () => {
  await client.flushdb();
});

describe('acquireDestinationSlot / releaseDestinationSlot', () => {
  it('acquires a slot below the limit', async () => {
    const acquired = await acquireDestinationSlot(client, {
      destinationId: 'd1',
      limit: 2,
      token: 't1',
      now: new Date(),
      leaseMs: 30_000,
    });
    expect(acquired).toBe(true);
    expect(await getDestinationSlotCount(client, 'd1')).toBe(1);
  });

  it('rejects acquisition once the limit is reached', async () => {
    const now = new Date();
    await acquireDestinationSlot(client, {
      destinationId: 'd1',
      limit: 2,
      token: 't1',
      now,
      leaseMs: 30_000,
    });
    await acquireDestinationSlot(client, {
      destinationId: 'd1',
      limit: 2,
      token: 't2',
      now,
      leaseMs: 30_000,
    });

    const third = await acquireDestinationSlot(client, {
      destinationId: 'd1',
      limit: 2,
      token: 't3',
      now,
      leaseMs: 30_000,
    });

    expect(third).toBe(false);
    expect(await getDestinationSlotCount(client, 'd1')).toBe(2);
  });

  it('frees the slot on release, allowing a new acquisition', async () => {
    const now = new Date();
    await acquireDestinationSlot(client, {
      destinationId: 'd1',
      limit: 1,
      token: 't1',
      now,
      leaseMs: 30_000,
    });
    expect(
      await acquireDestinationSlot(client, {
        destinationId: 'd1',
        limit: 1,
        token: 't2',
        now,
        leaseMs: 30_000,
      }),
    ).toBe(false);

    await releaseDestinationSlot(client, 'd1', 't1');

    expect(
      await acquireDestinationSlot(client, {
        destinationId: 'd1',
        limit: 1,
        token: 't2',
        now,
        leaseMs: 30_000,
      }),
    ).toBe(true);
  });

  it('recovers an abandoned slot once its lease expires (crash recovery)', async () => {
    const now = new Date();
    await acquireDestinationSlot(client, {
      destinationId: 'd1',
      limit: 1,
      token: 'crashed-worker',
      now,
      leaseMs: 100, // short lease so the test doesn't wait long
    });

    expect(
      await acquireDestinationSlot(client, {
        destinationId: 'd1',
        limit: 1,
        token: 't2',
        now,
        leaseMs: 30_000,
      }),
    ).toBe(false); // still held

    await new Promise((resolve) => setTimeout(resolve, 150));

    // Never explicitly released — the crashed worker's slot is pruned
    // lazily by this next acquisition attempt.
    const after = new Date(now.getTime() + 150);
    expect(
      await acquireDestinationSlot(client, {
        destinationId: 'd1',
        limit: 1,
        token: 't2',
        now: after,
        leaseMs: 30_000,
      }),
    ).toBe(true);
  });

  it("releasing another worker's token does not affect the actual holder's slot", async () => {
    const now = new Date();
    await acquireDestinationSlot(client, {
      destinationId: 'd1',
      limit: 1,
      token: 'real-holder',
      now,
      leaseMs: 30_000,
    });

    await releaseDestinationSlot(client, 'd1', 'not-a-real-token');

    expect(await getDestinationSlotCount(client, 'd1')).toBe(1);
    expect(
      await acquireDestinationSlot(client, {
        destinationId: 'd1',
        limit: 1,
        token: 'other',
        now,
        leaseMs: 30_000,
      }),
    ).toBe(false);
  });

  it('isolates concurrency counters per destination', async () => {
    const now = new Date();
    await acquireDestinationSlot(client, {
      destinationId: 'a',
      limit: 1,
      token: 't1',
      now,
      leaseMs: 30_000,
    });

    expect(
      await acquireDestinationSlot(client, {
        destinationId: 'b',
        limit: 1,
        token: 't1',
        now,
        leaseMs: 30_000,
      }),
    ).toBe(true);
  });

  it('concurrent acquisitions never exceed the limit (real race, many parallel callers)', async () => {
    const now = new Date();
    const limit = 5;
    const attempts = 50;

    const results = await Promise.all(
      Array.from({ length: attempts }, (_, i) =>
        acquireDestinationSlot(client, {
          destinationId: 'race-dest',
          limit,
          token: `token-${String(i)}`,
          now,
          leaseMs: 30_000,
        }),
      ),
    );

    const acquiredCount = results.filter(Boolean).length;
    expect(acquiredCount).toBe(limit);
    expect(await getDestinationSlotCount(client, 'race-dest')).toBe(limit);
  });

  it('uses a distinct key namespace from the scheduler', () => {
    expect(destinationConcurrencyKey('abc')).toBe('relay:destination:abc:concurrency');
  });
});
