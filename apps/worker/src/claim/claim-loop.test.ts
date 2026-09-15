import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSchedulerMetrics } from '../metrics.js';
import { ClaimLoop, type ClaimLoopOptions } from './claim-loop.js';

/**
 * Timing/control-flow tests using Vitest's fake timers with fully injected
 * `claimCandidatesFn`/`claimDeliveryFn`/`renewLeaseFn` — no real
 * PostgreSQL or Redis. Real end-to-end behavior (an actual Redis
 * candidate leading to an actual PostgreSQL claim, including staleness
 * and concurrency) is covered by `claim-flow.integration.test.ts`.
 */
const baseOptions = {
  workerId: 'worker-1',
  intervalMs: 20,
  batchSize: 10,
  leaseDurationMs: 1000,
  renewalIntervalMs: 500, // long enough that renewal ticks don't interfere with these assertions
};

function makeLoop(overrides: Partial<ClaimLoopOptions> = {}) {
  const logger = pino({ level: 'silent' });
  const metrics = createSchedulerMetrics();
  const deps = { db: {} as never, redis: {} as never };
  const loop = new ClaimLoop(deps, logger, metrics, { ...baseOptions, ...overrides });
  return { loop, metrics };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ClaimLoop', () => {
  it('asks for candidates on the configured interval', async () => {
    const claimCandidatesFn = vi.fn().mockResolvedValue([]);
    const { loop } = makeLoop({ claimCandidatesFn: claimCandidatesFn as never });

    loop.start();
    await vi.advanceTimersByTimeAsync(70);
    loop.stop();

    expect(claimCandidatesFn.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('attempts a PostgreSQL claim for every candidate returned by Redis', async () => {
    const claimCandidatesFn = vi.fn().mockResolvedValueOnce(['a', 'b', 'c']).mockResolvedValue([]);
    const claimDeliveryFn = vi.fn().mockResolvedValue(null);
    const { loop } = makeLoop({
      claimCandidatesFn: claimCandidatesFn as never,
      claimDeliveryFn: claimDeliveryFn as never,
    });

    loop.start();
    await vi.advanceTimersByTimeAsync(5);
    loop.stop();

    expect(claimDeliveryFn).toHaveBeenCalledTimes(3);
    const claimedIds = claimDeliveryFn.mock.calls.map(
      (call: unknown[]) => (call[1] as { deliveryId: string }).deliveryId,
    );
    expect(claimedIds.sort()).toEqual(['a', 'b', 'c']);
  });

  it('discards a stale candidate (claim returns null) without starting renewal or execution', async () => {
    const claimCandidatesFn = vi.fn().mockResolvedValueOnce(['stale-1']).mockResolvedValue([]);
    const claimDeliveryFn = vi.fn().mockResolvedValue(null);
    const execute = vi.fn().mockResolvedValue(undefined);
    const { loop, metrics } = makeLoop({
      claimCandidatesFn: claimCandidatesFn as never,
      claimDeliveryFn: claimDeliveryFn as never,
      execute,
    });

    loop.start();
    await vi.advanceTimersByTimeAsync(5);
    loop.stop();

    expect(execute).not.toHaveBeenCalled();
    expect(loop.activeLeaseCount).toBe(0);
    const claims = await metrics.workerClaimsTotal.get();
    const staleValue = claims.values.find((v) => v.labels.result === 'stale')?.value ?? 0;
    expect(staleValue).toBe(1);
  });

  it('starts a renewal loop and calls execute for a successful claim', async () => {
    const claimedRow = { id: 'delivery-1' };
    const claimCandidatesFn = vi.fn().mockResolvedValueOnce(['delivery-1']).mockResolvedValue([]);
    const claimDeliveryFn = vi.fn().mockResolvedValue(claimedRow);
    const renewLeaseFn = vi.fn().mockResolvedValue(true);
    let resolveExecute: () => void = () => {};
    const execute = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveExecute = resolve;
        }),
    );
    const { loop, metrics } = makeLoop({
      claimCandidatesFn: claimCandidatesFn as never,
      claimDeliveryFn: claimDeliveryFn as never,
      renewLeaseFn: renewLeaseFn as never,
      execute,
      renewalIntervalMs: 10,
    });

    loop.start();
    await vi.advanceTimersByTimeAsync(5);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(loop.activeLeaseCount).toBe(1);

    // While "executing" (still unresolved), renewal keeps firing.
    await vi.advanceTimersByTimeAsync(35);
    expect(renewLeaseFn.mock.calls.length).toBeGreaterThanOrEqual(2);

    resolveExecute();
    await vi.advanceTimersByTimeAsync(1);
    expect(loop.activeLeaseCount).toBe(0); // renewal stopped once execution finished

    loop.stop();
    const claims = await metrics.workerClaimsTotal.get();
    const claimedValue = claims.values.find((v) => v.labels.result === 'claimed')?.value ?? 0;
    expect(claimedValue).toBe(1);
  });

  it('does not start a second tick while one is still in progress (overlap guard)', async () => {
    let concurrentTicks = 0;
    let maxConcurrentTicks = 0;
    const claimCandidatesFn = vi.fn().mockImplementation(async () => {
      concurrentTicks++;
      maxConcurrentTicks = Math.max(maxConcurrentTicks, concurrentTicks);
      await new Promise((resolve) => setTimeout(resolve, 50));
      concurrentTicks--;
      return [];
    });
    const { loop } = makeLoop({
      claimCandidatesFn: claimCandidatesFn as never,
      intervalMs: 10,
    });

    loop.start();
    await vi.advanceTimersByTimeAsync(120);
    loop.stop();

    expect(maxConcurrentTicks).toBe(1);
  });

  it('backs off after a tick failure', async () => {
    const timestamps: number[] = [];
    const claimCandidatesFn = vi.fn().mockImplementation(() => {
      timestamps.push(Date.now());
      if (timestamps.length <= 2) return Promise.reject(new Error('redis down'));
      return Promise.resolve([]);
    });
    const { loop } = makeLoop({
      claimCandidatesFn: claimCandidatesFn as never,
      intervalMs: 10,
      maxBackoffMs: 1000,
    });

    loop.start();
    await vi.advanceTimersByTimeAsync(150);
    loop.stop();

    expect(timestamps.length).toBeGreaterThanOrEqual(3);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThan(15); // backed off past the plain interval
  });

  it('stop() stops all active lease renewal loops, not just the main loop', async () => {
    const claimCandidatesFn = vi.fn().mockResolvedValueOnce(['delivery-1']).mockResolvedValue([]);
    const claimDeliveryFn = vi.fn().mockResolvedValue({ id: 'delivery-1' });
    const renewLeaseFn = vi.fn().mockResolvedValue(true);
    const execute = vi.fn().mockImplementation(() => new Promise<void>(() => {})); // never resolves
    const { loop } = makeLoop({
      claimCandidatesFn: claimCandidatesFn as never,
      claimDeliveryFn: claimDeliveryFn as never,
      renewLeaseFn: renewLeaseFn as never,
      execute,
      renewalIntervalMs: 10,
    });

    loop.start();
    await vi.advanceTimersByTimeAsync(5);
    expect(loop.activeLeaseCount).toBe(1);

    loop.stop();
    expect(loop.activeLeaseCount).toBe(0);

    const callsAtStop = renewLeaseFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(renewLeaseFn.mock.calls.length).toBe(callsAtStop); // renewal loop for the still-"executing" delivery also stopped
  });
});
