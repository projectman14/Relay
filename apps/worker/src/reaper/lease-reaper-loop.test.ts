import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSchedulerMetrics } from '../metrics.js';
import { LeaseReaperLoop, type LeaseReaperLoopOptions } from './lease-reaper-loop.js';

/**
 * Timing/control-flow tests using Vitest's fake timers and an injected
 * `recoverFn` — no real PostgreSQL. See reconciliation-loop.test.ts's doc
 * comment for why real wall-clock waits and real I/O are avoided here.
 */
function makeLoop(overrides: Partial<LeaseReaperLoopOptions> = {}) {
  const logger = pino({ level: 'silent' });
  const metrics = createSchedulerMetrics();
  const loop = new LeaseReaperLoop({ db: {} as never }, logger, metrics, {
    intervalMs: 20,
    batchSize: 10,
    ...overrides,
  });
  return { loop, metrics };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('LeaseReaperLoop', () => {
  it('runs recoverFn on the configured interval', async () => {
    const recoverFn = vi.fn().mockResolvedValue([]);
    const { loop } = makeLoop({ recoverFn: recoverFn as never });

    loop.start();
    await vi.advanceTimersByTimeAsync(70);
    loop.stop();

    expect(recoverFn.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('records recovered count in metrics', async () => {
    const recoverFn = vi.fn().mockResolvedValue(['d1', 'd2', 'd3']);
    const { loop, metrics } = makeLoop({ recoverFn: recoverFn as never, intervalMs: 100 });

    loop.start();
    await vi.advanceTimersByTimeAsync(5);
    loop.stop();

    const recoveries = await metrics.leaseRecoveriesTotal.get();
    expect(recoveries.values[0]?.value ?? 0).toBe(3);
  });

  it('does not start a second run while one is still in progress', async () => {
    let concurrentRuns = 0;
    let maxConcurrentRuns = 0;
    const recoverFn = vi.fn().mockImplementation(async () => {
      concurrentRuns++;
      maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
      await new Promise((resolve) => setTimeout(resolve, 50));
      concurrentRuns--;
      return [];
    });
    const { loop } = makeLoop({ recoverFn: recoverFn as never, intervalMs: 10 });

    loop.start();
    await vi.advanceTimersByTimeAsync(120);
    loop.stop();

    expect(maxConcurrentRuns).toBe(1);
  });

  it('stops scheduling further runs after stop()', async () => {
    const recoverFn = vi.fn().mockResolvedValue([]);
    const { loop } = makeLoop({ recoverFn: recoverFn as never, intervalMs: 10 });

    loop.start();
    await vi.advanceTimersByTimeAsync(35);
    loop.stop();
    const callsAtStop = recoverFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(50);

    expect(recoverFn.mock.calls.length).toBe(callsAtStop);
  });

  it('backs off after a failure rather than retrying immediately', async () => {
    const timestamps: number[] = [];
    const recoverFn = vi.fn().mockImplementation(() => {
      timestamps.push(Date.now());
      if (timestamps.length <= 2) return Promise.reject(new Error('db down'));
      return Promise.resolve([]);
    });
    const { loop } = makeLoop({
      recoverFn: recoverFn as never,
      intervalMs: 10,
      maxBackoffMs: 1000,
    });

    loop.start();
    await vi.advanceTimersByTimeAsync(150);
    loop.stop();

    expect(timestamps.length).toBeGreaterThanOrEqual(3);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThan(15);
  });
});
