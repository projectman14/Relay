import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { SCHEDULED_DELIVERIES_KEY } from './keys.js';
import {
  claimReadyDeliveries,
  getOldestScheduledAt,
  getReadyCount,
  getScheduledCount,
  peekReadyDeliveryIds,
  scheduleDelivery,
  scheduleDeliveries,
  unscheduleDelivery,
} from './scheduler.js';

/**
 * Real-Redis integration tests for the scheduling coordination layer
 * (docs/07-TESTING.md "Redis integration tests": "sorted-set scheduling;
 * Lua atomic candidate acquisition"). Requires REDIS_URL to point at a
 * reachable, disposable Redis instance.
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

let client: Redis;

beforeAll(() => {
  client = new Redis(REDIS_URL, { lazyConnect: true });
});

afterAll(() => {
  client.disconnect();
});

afterEach(async () => {
  await client.del(SCHEDULED_DELIVERIES_KEY);
});

describe('scheduleDelivery', () => {
  it('adds the delivery to the ZSET with the correct score', async () => {
    const when = new Date('2026-01-01T00:00:00.000Z');
    await scheduleDelivery(client, 'delivery-A', when);

    const score = await client.zscore(SCHEDULED_DELIVERIES_KEY, 'delivery-A');
    expect(Number(score)).toBe(when.getTime());
  });

  it('updates the score (reschedule) rather than duplicating the member', async () => {
    await scheduleDelivery(client, 'delivery-A', new Date('2026-01-01T00:00:00.000Z'));
    const later = new Date('2026-01-01T01:00:00.000Z');
    await scheduleDelivery(client, 'delivery-A', later);

    expect(await getScheduledCount(client)).toBe(1);
    const score = await client.zscore(SCHEDULED_DELIVERIES_KEY, 'delivery-A');
    expect(Number(score)).toBe(later.getTime());
  });
});

describe('scheduleDeliveries (batch)', () => {
  it('adds multiple entries in one call', async () => {
    await scheduleDeliveries(client, [
      { deliveryId: 'delivery-A', nextAttemptAt: new Date('2026-01-01T00:00:00.000Z') },
      { deliveryId: 'delivery-B', nextAttemptAt: new Date('2026-01-01T00:00:10.000Z') },
    ]);
    expect(await getScheduledCount(client)).toBe(2);
  });

  it('is a no-op for an empty array', async () => {
    await expect(scheduleDeliveries(client, [])).resolves.toBeUndefined();
    expect(await getScheduledCount(client)).toBe(0);
  });
});

describe('unscheduleDelivery', () => {
  it('removes a scheduled entry', async () => {
    await scheduleDelivery(client, 'delivery-A', new Date());
    await unscheduleDelivery(client, 'delivery-A');
    expect(await client.zscore(SCHEDULED_DELIVERIES_KEY, 'delivery-A')).toBeNull();
  });

  it('is a no-op when the entry does not exist', async () => {
    await expect(unscheduleDelivery(client, 'never-scheduled')).resolves.toBeUndefined();
  });
});

describe('claimReadyDeliveries — ready lookup', () => {
  it('does not return a delivery scheduled in the future', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    await scheduleDelivery(client, 'future-delivery', new Date(now.getTime() + 60_000));

    const claimed = await claimReadyDeliveries(client, now, 10);
    expect(claimed).toEqual([]);
  });

  it('returns a delivery whose time has arrived', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    await scheduleDelivery(client, 'due-delivery', now);

    const claimed = await claimReadyDeliveries(client, now, 10);
    expect(claimed).toEqual(['due-delivery']);
  });

  it('removes claimed entries from the set', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    await scheduleDelivery(client, 'due-delivery', now);
    await claimReadyDeliveries(client, now, 10);

    expect(await getScheduledCount(client)).toBe(0);
  });
});

describe('claimReadyDeliveries — ordering', () => {
  it('returns multiple ready deliveries in ascending next_attempt_at order', async () => {
    const now = new Date('2026-01-01T00:10:00.000Z');
    await scheduleDeliveries(client, [
      { deliveryId: 'delivery-C', nextAttemptAt: new Date('2026-01-01T00:00:05.000Z') },
      { deliveryId: 'delivery-A', nextAttemptAt: new Date('2026-01-01T00:00:00.000Z') },
      { deliveryId: 'delivery-B', nextAttemptAt: new Date('2026-01-01T00:00:02.000Z') },
    ]);

    const claimed = await claimReadyDeliveries(client, now, 10);
    expect(claimed).toEqual(['delivery-A', 'delivery-B', 'delivery-C']);
  });

  it('respects the limit, leaving the remainder scheduled', async () => {
    const now = new Date('2026-01-01T00:10:00.000Z');
    await scheduleDeliveries(client, [
      { deliveryId: 'delivery-A', nextAttemptAt: new Date('2026-01-01T00:00:00.000Z') },
      { deliveryId: 'delivery-B', nextAttemptAt: new Date('2026-01-01T00:00:01.000Z') },
      { deliveryId: 'delivery-C', nextAttemptAt: new Date('2026-01-01T00:00:02.000Z') },
    ]);

    const claimed = await claimReadyDeliveries(client, now, 2);
    expect(claimed).toEqual(['delivery-A', 'delivery-B']);
    expect(await getScheduledCount(client)).toBe(1);
  });
});

describe('claimReadyDeliveries — atomic candidate acquisition', () => {
  it('never returns the same delivery to two concurrent callers', async () => {
    const now = new Date('2026-01-01T00:10:00.000Z');
    const entries = Array.from({ length: 50 }, (_, i) => ({
      deliveryId: `delivery-${i}`,
      nextAttemptAt: now,
    }));
    await scheduleDeliveries(client, entries);

    // 10 concurrent "callers" each trying to claim up to 10 at a time —
    // enough contention that, without atomicity, the same ID would be
    // claimed by more than one caller.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => claimReadyDeliveries(client, now, 10)),
    );

    const allClaimed = results.flat();
    expect(allClaimed).toHaveLength(50);
    expect(new Set(allClaimed).size).toBe(50); // no duplicates across callers
    expect(await getScheduledCount(client)).toBe(0);
  });
});

describe('getReadyCount / getScheduledCount / getOldestScheduledAt', () => {
  it('reports counts and the oldest entry correctly', async () => {
    const now = new Date('2026-01-01T00:10:00.000Z');
    await scheduleDeliveries(client, [
      { deliveryId: 'delivery-A', nextAttemptAt: new Date('2026-01-01T00:00:00.000Z') },
      { deliveryId: 'delivery-B', nextAttemptAt: new Date('2026-01-01T00:20:00.000Z') },
    ]);

    expect(await getScheduledCount(client)).toBe(2);
    expect(await getReadyCount(client, now)).toBe(1); // only delivery-A is due
    expect((await getOldestScheduledAt(client))?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('returns null for an empty set', async () => {
    expect(await getOldestScheduledAt(client)).toBeNull();
  });
});

describe('peekReadyDeliveryIds', () => {
  it('returns ready entries without removing them', async () => {
    const now = new Date('2026-01-01T00:10:00.000Z');
    await scheduleDelivery(client, 'delivery-A', new Date('2026-01-01T00:00:00.000Z'));

    const peeked = await peekReadyDeliveryIds(client, now, 10);
    expect(peeked).toEqual(['delivery-A']);
    expect(await getScheduledCount(client)).toBe(1); // still there
  });

  it('does not return future entries', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    await scheduleDelivery(client, 'future', new Date(now.getTime() + 60_000));
    expect(await peekReadyDeliveryIds(client, now, 10)).toEqual([]);
  });
});
