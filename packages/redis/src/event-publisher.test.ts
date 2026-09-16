/**
 * Real-Redis tests for the delivery event pub/sub channel (ADR-012).
 * Uses two independent Redis connections (one publisher, one subscriber)
 * to prove cross-connection propagation — the same shape as the
 * cross-process propagation `apps/api`'s broadcaster relies on.
 * Redis logical DB 13 — distinct from every other suite's DB.
 */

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

function envelope(overrides: Partial<DeliveryEventEnvelope> = {}): DeliveryEventEnvelope {
  return {
    projectId: 'proj_1',
    event: {
      version: 1,
      type: 'delivery.succeeded',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: {
        id: 'del_1',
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

function waitForMessage<T>(setup: (resolve: (value: T) => void) => void): Promise<T> {
  return new Promise((resolve) => setup(resolve));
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

    const wait = waitForMessage<void>((resolve) => {
      const check = setInterval(() => {
        if (received.length > 0) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });

    await publishDeliveryEvent(publisherClient, envelope());
    await wait;

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(envelope());
  });

  it('delivers to multiple independent subscriber connections (multi-instance propagation)', async () => {
    const secondSubscriber = new Redis(withLogicalDb(REDIS_URL, 13), { lazyConnect: true });
    await secondSubscriber.connect();
    try {
      const receivedA: DeliveryEventEnvelope[] = [];
      const receivedB: DeliveryEventEnvelope[] = [];
      await subscribeToDeliveryEvents(subscriberClient, (env) => receivedA.push(env));
      await subscribeToDeliveryEvents(secondSubscriber, (env) => receivedB.push(env));

      await publishDeliveryEvent(publisherClient, envelope({ projectId: 'proj_multi' }));

      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (receivedA.length > 0 && receivedB.length > 0) {
            clearInterval(check);
            resolve();
          }
        }, 10);
      });

      expect(receivedA[0]?.projectId).toBe('proj_multi');
      expect(receivedB[0]?.projectId).toBe('proj_multi');
    } finally {
      secondSubscriber.disconnect();
    }
  });

  it('ignores messages on unrelated channels', async () => {
    const received: DeliveryEventEnvelope[] = [];
    await subscribeToDeliveryEvents(subscriberClient, (env) => received.push(env));
    await subscriberClient.subscribe('relay:unrelated-channel');

    await publisherClient.publish('relay:unrelated-channel', JSON.stringify(envelope()));
    // Give any (incorrect) delivery a moment to arrive.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(received).toHaveLength(0);
  });

  it('reports a parse error for malformed JSON without throwing', async () => {
    const errors: string[] = [];
    await subscribeToDeliveryEvents(
      subscriberClient,
      () => {
        throw new Error('should not be called for malformed input');
      },
      (raw) => errors.push(raw),
    );

    await publisherClient.publish('relay:events', 'not json');

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (errors.length > 0) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });

    expect(errors).toEqual(['not json']);
  });

  it('reports a parse error for well-formed JSON that does not match the envelope shape', async () => {
    const errors: string[] = [];
    await subscribeToDeliveryEvents(
      subscriberClient,
      () => {
        throw new Error('should not be called for malformed input');
      },
      (raw) => errors.push(raw),
    );

    await publisherClient.publish('relay:events', JSON.stringify({ nope: true }));

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (errors.length > 0) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });

    expect(errors).toHaveLength(1);
  });
});
