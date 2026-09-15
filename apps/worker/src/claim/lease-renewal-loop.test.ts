import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSchedulerMetrics } from '../metrics.js';
import { LeaseRenewalLoop } from './lease-renewal-loop.js';

/**
 * Timing/control-flow tests using Vitest's fake timers and a fully
 * injected `renewFn` — no real PostgreSQL, so these stay fast and
 * deterministic (see reconciliation-loop.test.ts's doc comment for why
 * real wall-clock waits are avoided here).
 */
const baseOptions = {
  deliveryId: 'delivery-1',
  workerId: 'worker-1',
  leaseDurationMs: 1000,
  renewalIntervalMs: 20,
};

function makeLoop(renewFn: ReturnType<typeof vi.fn>) {
  const logger = pino({ level: 'silent' });
  const metrics = createSchedulerMetrics();
  const loop = new LeaseRenewalLoop({ db: {} as never }, logger, metrics, {
    ...baseOptions,
    renewFn: renewFn as never,
  });
  return { loop, metrics };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('LeaseRenewalLoop', () => {
  it('renews repeatedly on the configured interval while it succeeds', async () => {
    const renewFn = vi.fn().mockResolvedValue(true);
    const { loop } = makeLoop(renewFn);

    loop.start();
    await vi.advanceTimersByTimeAsync(70); // ~3-4 intervals
    loop.stop();

    expect(renewFn.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(loop.ownsLease).toBe(true);
  });

  it('stops and marks ownership lost when renewal returns false', async () => {
    const renewFn = vi.fn().mockResolvedValue(false);
    const { loop } = makeLoop(renewFn);

    loop.start();
    await vi.advanceTimersByTimeAsync(30);

    expect(loop.ownsLease).toBe(false);
    const callsAtLoss = renewFn.mock.calls.length;
    expect(callsAtLoss).toBeGreaterThanOrEqual(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(renewFn.mock.calls.length).toBe(callsAtLoss); // no further attempts
  });

  it('retries (does not stop) when a renewal attempt throws', async () => {
    const renewFn = vi.fn().mockRejectedValue(new Error('connection reset'));
    const { loop } = makeLoop(renewFn);

    loop.start();
    await vi.advanceTimersByTimeAsync(70);
    loop.stop();

    expect(renewFn.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(loop.ownsLease).toBe(true); // never definitively lost
  });

  it('records lease expiration metric only on definitive failure, not on error', async () => {
    const renewFn = vi.fn().mockRejectedValue(new Error('boom'));
    const { loop, metrics } = makeLoop(renewFn);

    loop.start();
    await vi.advanceTimersByTimeAsync(50);
    loop.stop();

    const expirations = await metrics.leaseExpirationsTotal.get();
    expect(expirations.values[0]?.value ?? 0).toBe(0);
  });

  it('stop() halts further renewal attempts', async () => {
    const renewFn = vi.fn().mockResolvedValue(true);
    const { loop } = makeLoop(renewFn);

    loop.start();
    await vi.advanceTimersByTimeAsync(25);
    loop.stop();
    const callsAtStop = renewFn.mock.calls.length;

    await vi.advanceTimersByTimeAsync(100);
    expect(renewFn.mock.calls.length).toBe(callsAtStop);
  });

  it('renewNow() renews immediately, outside the timer cadence', async () => {
    const renewFn = vi.fn().mockResolvedValue(true);
    const { loop } = makeLoop(renewFn);

    const result = await loop.renewNow();

    expect(result).toBe(true);
    expect(renewFn).toHaveBeenCalledTimes(1);
  });
});
