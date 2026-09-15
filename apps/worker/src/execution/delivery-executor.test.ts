import { DEFAULT_RETRY_POLICY } from '@relay/core';
import type { DeliveryRow } from '@relay/db';
import { pino } from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createSchedulerMetrics, type SchedulerMetrics } from '../metrics.js';
import { createDeliveryExecutor, type DeliveryExecutorOptions } from './delivery-executor.js';
import type { HttpExecutionResult } from './http-client.js';

/**
 * Fully injected unit tests — `loadContextFn`, `sendRequestFn`,
 * `recordOutcomeFn`, `scheduleDeliveryFn` are all mocked, so this never
 * touches real PostgreSQL/Redis/network. Verifies the orchestration
 * logic itself: classification wiring, retry scheduling integration,
 * lease-loss handling, and error normalization. Real end-to-end behavior
 * (including the DB transaction and real HTTP) is covered by
 * `delivery-flow.integration.test.ts`.
 */
function makeDelivery(overrides: Partial<DeliveryRow> = {}): DeliveryRow {
  return {
    id: 'delivery-1',
    eventId: 'event-1',
    destinationId: 'destination-1',
    status: 'in_flight',
    attemptCount: 0,
    nextAttemptAt: null,
    leaseExpiresAt: new Date('2026-01-01T00:00:30Z'),
    leaseOwner: 'worker-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    completedAt: null,
    replayedFrom: null,
    ...overrides,
  };
}

const baseContext = {
  delivery: makeDelivery(),
  event: {
    id: 'event-1',
    projectId: 'project-1',
    sourceId: 'source-1',
    receivedAt: new Date('2026-01-01T00:00:00Z'),
    method: 'POST',
    headers: { 'x-custom': 'abc' },
    body: Buffer.from('{"hello":"world"}'),
    bodySize: 18,
    contentType: 'application/json',
    signatureValid: null,
    dedupKey: null,
    parsed: null,
  },
  destination: {
    id: 'destination-1',
    projectId: 'project-1',
    sourceId: null,
    name: 'dest',
    type: 'http',
    url: 'https://destination.example/hook',
    signingSecretCiphertext: 'cipher',
    maxConcurrency: 5,
    rateLimitRps: null,
    retryPolicy: {},
    circuitState: 'closed',
    circuitOpenedAt: null,
    disabledAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  },
};

function successResult(
  overrides: Partial<Extract<HttpExecutionResult, { kind: 'response' }>> = {},
) {
  return {
    kind: 'response' as const,
    statusCode: 200,
    headers: {},
    body: Buffer.from('ok'),
    bodyTruncated: false,
    durationMs: 12,
    ...overrides,
  };
}

let metrics: SchedulerMetrics;
const logger = pino({ level: 'silent' });

beforeEach(() => {
  metrics = createSchedulerMetrics();
});

function makeExecutor(
  overrides: Partial<DeliveryExecutorOptions> = {},
  deps: { db?: unknown; redis?: unknown } = {},
) {
  const defaults = {
    responseTimeoutMs: 5000,
    totalTimeoutMs: 5000,
    maxResponseBodyBytes: 65536,
    workerId: 'worker-1',
    retryPolicy: DEFAULT_RETRY_POLICY,
    random: () => 0.5, // deterministic jitter
    now: () => new Date('2026-01-01T00:00:10Z'),
    loadContextFn: vi.fn().mockResolvedValue(baseContext),
    sendRequestFn: vi.fn().mockResolvedValue(successResult()),
    recordOutcomeFn: vi.fn().mockResolvedValue({ attemptId: 'attempt-1', ownershipRetained: true }),
    scheduleDeliveryFn: vi.fn().mockResolvedValue(undefined),
    releaseLeaseFn: vi.fn().mockResolvedValue(true),
    checkAdmissionFn: vi
      .fn()
      .mockResolvedValue({ allowed: true, concurrencyToken: 'token-1', circuitProbeToken: null }),
    releaseAdmissionFn: vi.fn().mockResolvedValue(undefined),
    concurrencySlotLeaseMs: 30_000,
    rateLimitBurstMultiplier: 1,
    rateLimitBucketTtlSeconds: 3600,
    circuitFailureThreshold: 5,
    circuitCooldownMs: 60_000,
    circuitProbeLeaseMs: 30_000,
    circuitStateTtlSeconds: 604_800,
    admissionRetryDelayMs: 2_000,
  };

  const merged = { ...defaults, ...overrides } as unknown as DeliveryExecutorOptions &
    typeof defaults;

  const executor = createDeliveryExecutor(
    { db: (deps.db ?? {}) as never, redis: (deps.redis ?? {}) as never },
    logger,
    metrics,
    merged,
  );

  return {
    executor,
    loadContextFn: merged.loadContextFn,
    sendRequestFn: merged.sendRequestFn,
    recordOutcomeFn: merged.recordOutcomeFn,
    scheduleDeliveryFn: merged.scheduleDeliveryFn,
    releaseLeaseFn: merged.releaseLeaseFn,
    checkAdmissionFn: merged.checkAdmissionFn,
    releaseAdmissionFn: merged.releaseAdmissionFn,
  };
}

describe('createDeliveryExecutor', () => {
  it('loads context, sends the request, and commits a success outcome', async () => {
    const { executor, sendRequestFn, recordOutcomeFn, scheduleDeliveryFn } = makeExecutor();
    const delivery = makeDelivery({ attemptCount: 0 });

    await executor(delivery, { renew: () => Promise.resolve(true) });

    expect(sendRequestFn).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://destination.example/hook', method: 'POST' }),
    );
    expect(recordOutcomeFn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        deliveryId: delivery.id,
        workerId: 'worker-1',
        attemptNumber: 1,
        statusCode: 200,
        newStatus: 'succeeded',
        newAttemptCount: 1,
      }),
    );
    expect(scheduleDeliveryFn).not.toHaveBeenCalled(); // terminal outcome, nothing to reschedule

    const attempts = await metrics.deliveryAttemptsTotal.get();
    expect(attempts.values[0]?.value).toBe(1);
    const deliveries = await metrics.deliveriesTotal.get();
    expect(deliveries.values.find((v) => v.labels.outcome === 'succeeded')?.value).toBe(1);
  });

  it('computes attempt number from the delivery row, not a fresh read', async () => {
    const { executor, recordOutcomeFn } = makeExecutor();
    const delivery = makeDelivery({ attemptCount: 3 });

    await executor(delivery, { renew: () => Promise.resolve(true) });

    expect(recordOutcomeFn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ attemptNumber: 4, newAttemptCount: 4 }),
    );
  });

  it('classifies a 5xx as retryable and schedules a retry in Redis after a successful commit', async () => {
    const { executor, recordOutcomeFn, scheduleDeliveryFn } = makeExecutor({
      sendRequestFn: vi.fn().mockResolvedValue(successResult({ statusCode: 503 })) as never,
    });
    const delivery = makeDelivery({ attemptCount: 0 });

    await executor(delivery, { renew: () => Promise.resolve(true) });

    expect(recordOutcomeFn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ newStatus: 'pending', newAttemptCount: 1 }),
    );
    expect(scheduleDeliveryFn).toHaveBeenCalledTimes(1);
    const retries = await metrics.deliveryRetriesTotal.get();
    expect(retries.values[0]?.value).toBe(1);
  });

  it('classifies a terminal 4xx as a permanent failure, no retry scheduled', async () => {
    const { executor, recordOutcomeFn, scheduleDeliveryFn } = makeExecutor({
      sendRequestFn: vi.fn().mockResolvedValue(successResult({ statusCode: 400 })) as never,
    });

    await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

    expect(recordOutcomeFn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ newStatus: 'failed' }),
    );
    expect(scheduleDeliveryFn).not.toHaveBeenCalled();
    const failures = await metrics.deliveryFailuresTotal.get();
    expect(failures.values.find((v) => v.labels.reason === 'terminal')?.value).toBe(1);
  });

  it('exhausts retries into dead once maxAttempts is reached', async () => {
    const { executor, recordOutcomeFn } = makeExecutor({
      sendRequestFn: vi.fn().mockResolvedValue(successResult({ statusCode: 500 })) as never,
    });
    const delivery = makeDelivery({ attemptCount: DEFAULT_RETRY_POLICY.maxAttempts - 1 });

    await executor(delivery, { renew: () => Promise.resolve(true) });

    expect(recordOutcomeFn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ newStatus: 'dead' }),
    );
    const failures = await metrics.deliveryFailuresTotal.get();
    expect(failures.values.find((v) => v.labels.reason === 'exhausted')?.value).toBe(1);
  });

  it('treats a timeout as retryable and increments the timeout metric by phase', async () => {
    const { executor } = makeExecutor({
      sendRequestFn: vi.fn().mockResolvedValue({
        kind: 'timeout',
        phase: 'response',
        durationMs: 5000,
        message: 'timed out',
      }) as never,
    });

    await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

    const timeouts = await metrics.deliveryTimeoutsTotal.get();
    expect(timeouts.values.find((v) => v.labels.phase === 'response')?.value).toBe(1);
  });

  it('treats a network error as retryable', async () => {
    const { executor, recordOutcomeFn } = makeExecutor({
      sendRequestFn: vi.fn().mockResolvedValue({
        kind: 'network_error',
        durationMs: 5,
        message: 'ECONNREFUSED',
      }) as never,
    });

    await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

    expect(recordOutcomeFn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ newStatus: 'pending', error: 'ECONNREFUSED' }),
    );
  });

  it('honors a valid Retry-After header on a retryable response', async () => {
    const { executor, recordOutcomeFn } = makeExecutor({
      sendRequestFn: vi
        .fn()
        .mockResolvedValue(
          successResult({ statusCode: 429, headers: { 'retry-after': '120' } }),
        ) as never,
    });

    await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

    const call = recordOutcomeFn.mock.calls[0]?.[1] as { newNextAttemptAt: Date };
    // now() is fixed at 00:00:10Z; Retry-After: 120s -> 00:02:10Z.
    expect(call.newNextAttemptAt.toISOString()).toBe('2026-01-01T00:02:10.000Z');
  });

  it('does not apply the delivery outcome or schedule a retry when the lease was lost', async () => {
    const { executor, scheduleDeliveryFn } = makeExecutor({
      sendRequestFn: vi.fn().mockResolvedValue(successResult({ statusCode: 500 })) as never,
      recordOutcomeFn: vi
        .fn()
        .mockResolvedValue({ attemptId: 'attempt-1', ownershipRetained: false }) as never,
    });

    await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

    expect(scheduleDeliveryFn).not.toHaveBeenCalled();
    const leaseLost = await metrics.deliveryLeaseLostTotal.get();
    expect(leaseLost.values[0]?.value).toBe(1);
    const deliveries = await metrics.deliveriesTotal.get();
    expect(deliveries.values.every((v) => v.value === 0)).toBe(true); // no terminal outcome recorded
  });

  it('treats a unique-violation on commit as a lost race, not a crash', async () => {
    const uniqueViolation = Object.assign(new Error('duplicate key'), { code: '23505' });
    const { executor } = makeExecutor({
      recordOutcomeFn: vi.fn().mockRejectedValue(uniqueViolation) as never,
    });

    await expect(
      executor(makeDelivery(), { renew: () => Promise.resolve(true) }),
    ).resolves.toBeUndefined();

    const leaseLost = await metrics.deliveryLeaseLostTotal.get();
    expect(leaseLost.values[0]?.value).toBe(1);
  });

  it('re-throws a non-unique-violation error from the outcome commit', async () => {
    const { executor } = makeExecutor({
      recordOutcomeFn: vi.fn().mockRejectedValue(new Error('connection reset')) as never,
    });

    await expect(executor(makeDelivery(), { renew: () => Promise.resolve(true) })).rejects.toThrow(
      'connection reset',
    );
  });

  it('does not schedule into Redis when scheduling fails — logs and continues', async () => {
    const { executor, scheduleDeliveryFn } = makeExecutor({
      sendRequestFn: vi.fn().mockResolvedValue(successResult({ statusCode: 500 })) as never,
      scheduleDeliveryFn: vi.fn().mockRejectedValue(new Error('redis down')) as never,
    });

    await expect(
      executor(makeDelivery(), { renew: () => Promise.resolve(true) }),
    ).resolves.toBeUndefined();
    expect(scheduleDeliveryFn).toHaveBeenCalledTimes(1);
  });

  it('does nothing and logs when the execution context cannot be loaded', async () => {
    const { executor, sendRequestFn, recordOutcomeFn } = makeExecutor({
      loadContextFn: vi.fn().mockResolvedValue(null) as never,
    });

    await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

    expect(sendRequestFn).not.toHaveBeenCalled();
    expect(recordOutcomeFn).not.toHaveBeenCalled();
  });

  describe('destination admission', () => {
    it.each(['circuit_open', 'rate_limited', 'concurrency_full'] as const)(
      'never executes HTTP, never records an attempt, and releases the lease on %s rejection',
      async (reason) => {
        const { executor, sendRequestFn, recordOutcomeFn, releaseLeaseFn, scheduleDeliveryFn } =
          makeExecutor({
            checkAdmissionFn: vi
              .fn()
              .mockResolvedValue({ allowed: false, reason, retryAfterMs: 1234 }) as never,
          });
        const delivery = makeDelivery();

        await executor(delivery, { renew: () => Promise.resolve(true) });

        expect(sendRequestFn).not.toHaveBeenCalled();
        expect(recordOutcomeFn).not.toHaveBeenCalled();
        expect(releaseLeaseFn).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ deliveryId: delivery.id, workerId: 'worker-1' }),
        );
        const releaseCall = releaseLeaseFn.mock.calls[0]?.[1] as { nextAttemptAt: Date };
        expect(releaseCall.nextAttemptAt.getTime()).toBe(
          new Date('2026-01-01T00:00:10Z').getTime() + 1234,
        );
        expect(scheduleDeliveryFn).toHaveBeenCalledWith(
          expect.anything(),
          delivery.id,
          releaseCall.nextAttemptAt,
        );

        const attempts = await metrics.deliveryAttemptsTotal.get();
        expect(attempts.values[0]?.value ?? 0).toBe(0);
      },
    );

    it('does not reschedule into Redis if the lease was already lost by the time admission was rejected', async () => {
      const { executor, scheduleDeliveryFn } = makeExecutor({
        checkAdmissionFn: vi.fn().mockResolvedValue({
          allowed: false,
          reason: 'concurrency_full',
          retryAfterMs: 1000,
        }) as never,
        releaseLeaseFn: vi.fn().mockResolvedValue(false) as never,
      });

      await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

      expect(scheduleDeliveryFn).not.toHaveBeenCalled();
    });

    it('fails closed (reschedules, never executes) if the admission check itself throws', async () => {
      const { executor, sendRequestFn, releaseLeaseFn } = makeExecutor({
        checkAdmissionFn: vi.fn().mockRejectedValue(new Error('redis unavailable')) as never,
      });

      await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

      expect(sendRequestFn).not.toHaveBeenCalled();
      expect(releaseLeaseFn).toHaveBeenCalled();
    });

    it('always releases admission (concurrency slot) after execution, mapping outcome to a circuit signal', async () => {
      const { executor, releaseAdmissionFn } = makeExecutor({
        sendRequestFn: vi.fn().mockResolvedValue(successResult({ statusCode: 200 })) as never,
      });

      await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

      expect(releaseAdmissionFn).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        'destination-1',
        expect.objectContaining({ concurrencyToken: 'token-1' }),
        'success',
      );
    });

    it('maps a retryable failure to a circuit failure signal', async () => {
      const { executor, releaseAdmissionFn } = makeExecutor({
        sendRequestFn: vi.fn().mockResolvedValue(successResult({ statusCode: 503 })) as never,
      });

      await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

      expect(releaseAdmissionFn).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        'destination-1',
        expect.anything(),
        'failure',
      );
    });

    it('maps a terminal (ordinary application) failure to a neutral circuit signal', async () => {
      const { executor, releaseAdmissionFn } = makeExecutor({
        sendRequestFn: vi.fn().mockResolvedValue(successResult({ statusCode: 400 })) as never,
      });

      await executor(makeDelivery(), { renew: () => Promise.resolve(true) });

      expect(releaseAdmissionFn).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        'destination-1',
        expect.anything(),
        'neutral',
      );
    });

    it('releases admission even when the outcome commit throws unexpectedly', async () => {
      const { executor, releaseAdmissionFn } = makeExecutor({
        recordOutcomeFn: vi.fn().mockRejectedValue(new Error('db down')) as never,
      });

      await expect(
        executor(makeDelivery(), { renew: () => Promise.resolve(true) }),
      ).rejects.toThrow('db down');

      expect(releaseAdmissionFn).toHaveBeenCalled();
    });
  });
});
