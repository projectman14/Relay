/**
 * Real-Redis tests for the delivery event pub/sub channel (ADR-012).
 * Uses two independent Redis connections (one publisher, one subscriber)
 * to prove cross-connection propagation — the same shape as the
 * cross-process propagation `apps/api`'s broadcaster relies on.
 * Redis logical DB 13 — distinct from every other suite's DB.
 */

import { randomUUID } from 'node:crypto';

import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { publishDeliveryEvent, type DeliveryEventEnvelope } from './event-publisher.js';
import { subscribeToDeliveryEvents, unsubscribeFromDeliveryEvents } from './event-subscriber.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

/**
 * `relay:events` is a single global channel by design (ADR-012 — "one
 * channel, not one per project"), and Redis pub/sub delivery is NOT
 * scoped by logical DB the way ordinary keys are. When the full
 * workspace test suite runs (Turborepo fans `packages/redis`, `apps/api`,
 * and `apps/worker` out as separate concurrent processes against the
 * same real Redis server), this file's subscriber genuinely receives
 * real delivery events published by those other suites' own integration
 * tests, interleaved with whatever this file publishes itself.
 *
 * Every test below therefore tags its own envelope with a unique
 * `data.id` and asserts against messages matching that id specifically,
 * rather than assuming the channel is exclusively this file's — the
 * previous version of these tests implicitly assumed exclusive channel
 * ownership, which was never actually true and is what caused
 * intermittent CI failures once cross-suite timing lined up badly.
 */
function envelope(overrides: Partial<DeliveryEventEnvelope> = {}): DeliveryEventEnvelope {
  return {
    projectId: 'proj_1',
    event: {
      version: 1,
      type: 'delivery.succeeded',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: {
        id: `del_${randomUUID()}`,
        eventId: 'evt_1',
        sourceId: 'src_1',
        destinationId: 'dest_1',
        status: 'succeeded',
        attemptCount: 1,
      },
    },
    ...overrides,
  };
}

function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = setInterval(() => {
      if (predicate()) {
        clearInterval(check);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(check);
        reject(new Error(`waitUntil timed out after ${timeoutMs}ms`));
      }
    }, 10);
  });
}

let publisherClient: Redis;
let subscriberClient: Redis;

beforeAll(async () => {
  publisherClient = new Redis(withLogicalDb(REDIS_URL, 13), { lazyConnect: true });
  subscriberClient = new Redis(withLogicalDb(REDIS_URL, 13), { lazyConnect: true });
  await publisherClient.connect();
  await subscriberClient.connect();
}, 30_000);

afterAll(() => {
  publisherClient.disconnect();
  subscriberClient.disconnect();
});

beforeEach(async () => {
  subscriberClient.removeAllListeners('message');
  await unsubscribeFromDeliveryEvents(subscriberClient).catch(() => {});
});

describe('publishDeliveryEvent / subscribeToDeliveryEvents', () => {
  it('delivers a published envelope to a subscriber on a different connection', async () => {
    const received: DeliveryEventEnvelope[] = [];
    await subscribeToDeliveryEvents(subscriberClient, (env) => received.push(env));

    const expected = envelope();
    await publishDeliveryEvent(publisherClient, expected);
    await waitUntil(() => received.some((env) => env.event.data.id === expected.event.data.id));

    const match = received.find((env) => env.event.data.id === expected.event.data.id);
    expect(match).toEqual(expected);
  });

  it('delivers to multiple independent subscriber connections (multi-instance propagation)', async () => {
    const secondSubscriber = new Redis(withLogicalDb(REDIS_URL, 13), { lazyConnect: true });
    await secondSubscriber.connect();
    try {
      const receivedA: DeliveryEventEnvelope[] = [];
      const receivedB: DeliveryEventEnvelope[] = [];
      await subscribeToDeliveryEvents(subscriberClient, (env) => receivedA.push(env));
      await subscribeToDeliveryEvents(secondSubscriber, (env) => receivedB.push(env));

      const expected = envelope({ projectId: 'proj_multi' });
      await publishDeliveryEvent(publisherClient, expected);

      await waitUntil(
        () =>
          receivedA.some((env) => env.event.data.id === expected.event.data.id) &&
          receivedB.some((env) => env.event.data.id === expected.event.data.id),
      );

      const matchA = receivedA.find((env) => env.event.data.id === expected.event.data.id);
      const matchB = receivedB.find((env) => env.event.data.id === expected.event.data.id);
      expect(matchA?.projectId).toBe('proj_multi');
      expect(matchB?.projectId).toBe('proj_multi');
    } finally {
      secondSubscriber.disconnect();
    }
  });

  it('ignores messages on unrelated channels', async () => {
    const received: DeliveryEventEnvelope[] = [];
    await subscribeToDeliveryEvents(subscriberClient, (env) => received.push(env));
    await subscriberClient.subscribe('relay:unrelated-channel');

    const decoy = envelope();
    await publisherClient.publish('relay:unrelated-channel', JSON.stringify(decoy));
    // Give any (incorrect) delivery a moment to arrive. `received` may
    // legitimately contain OTHER suites' real events published to
    // `relay:events` concurrently (see the module doc comment above) —
    // what matters is that this specific decoy, published only to the
    // unrelated channel, never shows up on the delivery-events listener.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(received.some((env) => env.event.data.id === decoy.event.data.id)).toBe(false);
  });

  it('reports a parse error for malformed JSON without throwing', async () => {
    const errors: string[] = [];
    // Does not throw from `onEvent`: other suites' real, well-formed
    // envelopes can legitimately arrive on this shared channel
    // concurrently (see the module doc comment above) and must not be
    // mistaken for a bug in this test.
    await subscribeToDeliveryEvents(
      subscriberClient,
      () => {},
      (raw) => errors.push(raw),
    );

    await publisherClient.publish('relay:events', 'not json');
    await waitUntil(() => errors.includes('not json'));

    expect(errors).toContain('not json');
  });

  it('reports a parse error for well-formed JSON that does not match the envelope shape', async () => {
    const errors: string[] = [];
    await subscribeToDeliveryEvents(
      subscriberClient,
      () => {},
      (raw) => errors.push(raw),
    );

    const malformed = JSON.stringify({ nope: true });
    await publisherClient.publish('relay:events', malformed);
    await waitUntil(() => errors.includes(malformed));

    expect(errors).toContain(malformed);
  });
});
