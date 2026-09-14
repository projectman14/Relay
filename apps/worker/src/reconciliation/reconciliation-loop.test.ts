import { createRedisClient, disconnectRedis, type Redis } from '@relay/redis';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createSchedulerMetrics } from '../metrics.js';
import type { ReconcileDependencies, ReconcileResult } from './reconcile.js';
import { ReconciliationLoop, type ReconciliationLoopOptions } from './reconciliation-loop.js';

/**
 * Timing/control-flow tests for the loop wrapper — overlap prevention and
 * failure backoff — using an injected fake `reconcileFn` rather than real
 * PostgreSQL, so these stay fast and deterministic. `reconcileOnce`'s own
 * behavior is covered by `reconcile.test.ts` against real infrastructure.
 * Gauge refresh still uses a real (empty) Redis instance.
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

let redis: Redis;

beforeAll(() => {
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 2) });
});

afterAll(() => {
  disconnectRedis(redis);
});

afterEach(async () => {
  await redis.flushdb();
});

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
  const deps: ReconcileDependencies = { db: {} as never, redis };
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

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('ReconciliationLoop', () => {
  it('runs reconcileFn on the configured interval', async () => {
    const reconcileFn = vi.fn().mockResolvedValue(okResult);
    const { loop } = makeLoop(reconcileFn, { intervalMs: 15 });

    loop.start();
    await wait(70); // ~4 intervals
    loop.stop();

    expect(reconcileFn.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('does not start a second run while one is still in progress (overlap guard)', async () => {
    let concurrentRuns = 0;
    let maxConcurrentRuns = 0;
    const reconcileFn = vi.fn().mockImplementation(async () => {
      concurrentRuns++;
      maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
      await wait(50); // much slower than the interval below
      concurrentRuns--;
      return okResult;
    });
    const { loop } = makeLoop(reconcileFn, { intervalMs: 10 });

    loop.start();
    await wait(120);
    loop.stop();
    await wait(60); // let any in-flight run finish

    expect(maxConcurrentRuns).toBe(1);
  });

  it('stops scheduling further runs after stop()', async () => {
    const reconcileFn = vi.fn().mockResolvedValue(okResult);
    const { loop } = makeLoop(reconcileFn, { intervalMs: 10 });

    loop.start();
    await wait(35);
    loop.stop();
    const callsAtStop = reconcileFn.mock.calls.length;
    await wait(50);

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
    await wait(150);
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
    await wait(60);
    loop.stop();

    const runsTotal = await metrics.reconciliationRunsTotal.get();
    const successValue = runsTotal.values.find((v) => v.labels.result === 'success')?.value ?? 0;
    const failureValue = runsTotal.values.find((v) => v.labels.result === 'failure')?.value ?? 0;
    expect(successValue).toBeGreaterThanOrEqual(1);
    expect(failureValue).toBeGreaterThanOrEqual(1);
  });
});
