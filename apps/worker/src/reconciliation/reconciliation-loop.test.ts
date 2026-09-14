import type { Redis } from '@relay/redis';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSchedulerMetrics } from '../metrics.js';
import type { ReconcileDependencies, ReconcileResult } from './reconcile.js';
import { ReconciliationLoop, type ReconciliationLoopOptions } from './reconciliation-loop.js';

/**
 * Timing/control-flow tests for the loop wrapper — overlap prevention and
 * failure backoff — using an injected fake `reconcileFn` rather than real
 * PostgreSQL, so these stay fast. `reconcileOnce`'s own behavior is covered
 * by `reconcile.test.ts` against real infrastructure.
 *
 * Uses Vitest's fake timers (`vi.advanceTimersByTimeAsync`) rather than
 * real wall-clock `setTimeout` waits: real-time assertions on short
 * millisecond windows are flaky under CI runners, whose scheduling is far
 * noisier than a local machine (this suite failed intermittently in CI
 * for exactly that reason before this change).
 *
 * The Redis dependency is a lightweight in-memory stub, not a real
 * connection: mixing fake timers with genuine socket I/O is itself
 * unreliable (real network callbacks don't advance with
 * `vi.advanceTimersByTimeAsync`, since it only governs `setTimeout`/
 * `Date`/etc., not libuv's I/O phases) — and these tests only need to
 * verify the loop's timing/control-flow, not gauge-refresh's actual
 * Redis queries (which aren't exercised against real Redis anywhere in
 * this repo either, being two one-line pass-throughs — see
 * `packages/redis/src/scheduler.ts`'s `getReadyCount`/
 * `getOldestScheduledAt`, covered directly there).
 */
function fakeRedis(): Redis {
  return {
    zcount: () => Promise.resolve(0),
    zrange: () => Promise.resolve([]),
  } as unknown as Redis;
}

const okResult: ReconcileResult = {
  syncedCount: 0,
  staleRemovedCount: 0,
  truncated: false,
  durationMs: 1,
};

function makeLoop(
  reconcileFn: NonNullable<ReconciliationLoopOptions['reconcileFn']>,
  overrides: Partial<{ intervalMs: number; maxBackoffMs: number }> = {},
) {
  const deps: ReconcileDependencies = { db: {} as never, redis: fakeRedis() };
  const logger = pino({ level: 'silent' });
  const metrics = createSchedulerMetrics();
  const loop = new ReconciliationLoop(deps, logger, metrics, {
    intervalMs: overrides.intervalMs ?? 20,
    horizonMs: 300_000,
    batchSize: 10,
    maxBatchesPerRun: 1,
    maxBackoffMs: overrides.maxBackoffMs ?? 200,
    reconcileFn,
  });
  return { loop, metrics };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ReconciliationLoop', () => {
  it('runs reconcileFn on the configured interval', async () => {
    const reconcileFn = vi.fn().mockResolvedValue(okResult);
    const { loop } = makeLoop(reconcileFn, { intervalMs: 15 });

    loop.start();
    await vi.advanceTimersByTimeAsync(70); // ~4 intervals
    loop.stop();

    expect(reconcileFn.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('does not start a second run while one is still in progress (overlap guard)', async () => {
    let concurrentRuns = 0;
    let maxConcurrentRuns = 0;
    const reconcileFn = vi.fn().mockImplementation(async () => {
      concurrentRuns++;
      maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
      await new Promise((resolve) => setTimeout(resolve, 50)); // much slower than the interval below
      concurrentRuns--;
      return okResult;
    });
    const { loop } = makeLoop(reconcileFn, { intervalMs: 10 });

    loop.start();
    await vi.advanceTimersByTimeAsync(120);
    loop.stop();
    await vi.advanceTimersByTimeAsync(60); // let any in-flight run finish

    expect(maxConcurrentRuns).toBe(1);
  });

  it('stops scheduling further runs after stop()', async () => {
    const reconcileFn = vi.fn().mockResolvedValue(okResult);
    const { loop } = makeLoop(reconcileFn, { intervalMs: 10 });

    loop.start();
    await vi.advanceTimersByTimeAsync(35);
    loop.stop();
    const callsAtStop = reconcileFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(50);

    expect(reconcileFn.mock.calls.length).toBe(callsAtStop);
  });

  it('backs off after a failure rather than retrying immediately', async () => {
    const callTimestamps: number[] = [];
    const reconcileFn = vi.fn().mockImplementation(() => {
      callTimestamps.push(Date.now());
      if (callTimestamps.length <= 2) {
        return Promise.reject(new Error('simulated failure'));
      }
      return Promise.resolve(okResult);
    });
    const { loop } = makeLoop(reconcileFn, { intervalMs: 10, maxBackoffMs: 1000 });

    loop.start();
    await vi.advanceTimersByTimeAsync(150);
    loop.stop();

    expect(callTimestamps.length).toBeGreaterThanOrEqual(3);
    // The gap after the first failure should be larger than the plain
    // interval (backoff), not equal to it.
    const gapAfterFirstFailure = callTimestamps[1]! - callTimestamps[0]!;
    expect(gapAfterFirstFailure).toBeGreaterThan(15); // > intervalMs
  });

  it('records success/failure metrics', async () => {
    const reconcileFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(okResult);
    const { loop, metrics } = makeLoop(reconcileFn, { intervalMs: 15 });

    loop.start();
    await vi.advanceTimersByTimeAsync(60);
    loop.stop();

    const runsTotal = await metrics.reconciliationRunsTotal.get();
    const successValue = runsTotal.values.find((v) => v.labels.result === 'success')?.value ?? 0;
    const failureValue = runsTotal.values.find((v) => v.labels.result === 'failure')?.value ?? 0;
    expect(successValue).toBeGreaterThanOrEqual(1);
    expect(failureValue).toBeGreaterThanOrEqual(1);
  });
});
