import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  abortDestinationCircuitProbe,
  admitDestinationCircuit,
  getDestinationCircuitState,
  recordDestinationCircuitOutcome,
} from './destination-circuit.js';

/**
 * Real-Redis tests for distributed circuit-breaker coordination
 * (docs/04-DELIVERY-ENGINE.md "Circuit breaker"). Redis logical DB 6.
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

let client: Redis;

beforeAll(() => {
  client = new Redis(withLogicalDb(REDIS_URL, 6), { lazyConnect: true });
});

afterAll(() => {
  client.disconnect();
});

afterEach(async () => {
  await client.flushdb();
});

const COOLDOWN_MS = 1000;
const PROBE_LEASE_MS = 5000;
const THRESHOLD = 3;
const STATE_TTL_S = 3600;

describe('a fresh destination defaults to closed', () => {
  it('admits and reports closed with no prior state', async () => {
    const admission = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: new Date(),
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: randomUUID(),
    });
    expect(admission).toEqual({
      allowed: true,
      state: 'closed',
      probeToken: null,
      retryAfterMs: 0,
    });
    expect(await getDestinationCircuitState(client, 'd1')).toBe('closed');
  });
});

describe('closed -> open', () => {
  it('opens after failureThreshold consecutive failures', async () => {
    const now = new Date();
    for (let i = 0; i < THRESHOLD - 1; i++) {
      const result = await recordDestinationCircuitOutcome(client, {
        destinationId: 'd1',
        now,
        success: false,
        failureThreshold: THRESHOLD,
        probeToken: null,
        stateTtlSeconds: STATE_TTL_S,
      });
      expect(result.state).toBe('closed');
      expect(result.transition).toBeNull();
    }

    const opening = await recordDestinationCircuitOutcome(client, {
      destinationId: 'd1',
      now,
      success: false,
      failureThreshold: THRESHOLD,
      probeToken: null,
      stateTtlSeconds: STATE_TTL_S,
    });
    expect(opening).toEqual({ state: 'open', transition: 'closed_to_open' });
  });

  it('a success resets the consecutive-failure count', async () => {
    const now = new Date();
    await recordDestinationCircuitOutcome(client, {
      destinationId: 'd1',
      now,
      success: false,
      failureThreshold: THRESHOLD,
      probeToken: null,
      stateTtlSeconds: STATE_TTL_S,
    });
    await recordDestinationCircuitOutcome(client, {
      destinationId: 'd1',
      now,
      success: true,
      failureThreshold: THRESHOLD,
      probeToken: null,
      stateTtlSeconds: STATE_TTL_S,
    });

    // Two more failures should NOT open it (threshold=3, counter was reset).
    for (let i = 0; i < THRESHOLD - 1; i++) {
      const result = await recordDestinationCircuitOutcome(client, {
        destinationId: 'd1',
        now,
        success: false,
        failureThreshold: THRESHOLD,
        probeToken: null,
        stateTtlSeconds: STATE_TTL_S,
      });
      expect(result.state).toBe('closed');
    }
  });

  it('rejects admission while open, before cooldown elapses', async () => {
    const now = new Date();
    for (let i = 0; i < THRESHOLD; i++) {
      await recordDestinationCircuitOutcome(client, {
        destinationId: 'd1',
        now,
        success: false,
        failureThreshold: THRESHOLD,
        probeToken: null,
        stateTtlSeconds: STATE_TTL_S,
      });
    }

    const admission = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: new Date(now.getTime() + 10),
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: randomUUID(),
    });
    expect(admission.allowed).toBe(false);
    expect(admission.state).toBe('open');
    expect(admission.retryAfterMs).toBeGreaterThan(0);
  });
});

describe('open -> half_open', () => {
  async function openTheCircuit(now: Date) {
    for (let i = 0; i < THRESHOLD; i++) {
      await recordDestinationCircuitOutcome(client, {
        destinationId: 'd1',
        now,
        success: false,
        failureThreshold: THRESHOLD,
        probeToken: null,
        stateTtlSeconds: STATE_TTL_S,
      });
    }
  }

  it('transitions to half_open and grants exactly one probe once cooldown elapses', async () => {
    const now = new Date();
    await openTheCircuit(now);

    const afterCooldown = new Date(now.getTime() + COOLDOWN_MS + 1);
    const admission = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'probe-token',
    });

    expect(admission.allowed).toBe(true);
    expect(admission.state).toBe('half_open');
    expect(admission.probeToken).toBe('probe-token');
    expect(await getDestinationCircuitState(client, 'd1')).toBe('half_open');
  });

  it('only one concurrent probe is ever granted (real race across many callers)', async () => {
    const now = new Date();
    await openTheCircuit(now);

    const afterCooldown = new Date(now.getTime() + COOLDOWN_MS + 1);
    const admissions = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        admitDestinationCircuit(client, {
          destinationId: 'd1',
          now: afterCooldown,
          cooldownMs: COOLDOWN_MS,
          probeLeaseMs: PROBE_LEASE_MS,
          token: `probe-${String(i)}`,
        }),
      ),
    );

    const granted = admissions.filter((a) => a.allowed);
    expect(granted).toHaveLength(1);
    // Every caller observes half_open, whether or not it got the probe.
    expect(admissions.every((a) => a.state === 'half_open')).toBe(true);
  });

  it('rejects further admissions while a probe is already in flight', async () => {
    const now = new Date();
    await openTheCircuit(now);
    const afterCooldown = new Date(now.getTime() + COOLDOWN_MS + 1);

    await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'first-probe',
    });

    const second = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'second-probe',
    });

    expect(second.allowed).toBe(false);
    expect(second.state).toBe('half_open');
  });

  it('recovers from a crashed prober once the probe lock expires', async () => {
    const now = new Date();
    await openTheCircuit(now);
    const afterCooldown = new Date(now.getTime() + COOLDOWN_MS + 1);

    await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: 100, // short lease
      token: 'crashed-prober',
    });

    await new Promise((resolve) => setTimeout(resolve, 150));

    const retried = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: new Date(afterCooldown.getTime() + 150),
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'new-prober',
    });

    expect(retried.allowed).toBe(true);
    expect(retried.probeToken).toBe('new-prober');
  });
});

describe('half_open -> closed / half_open -> open', () => {
  async function toHalfOpen(now: Date, probeToken: string) {
    for (let i = 0; i < THRESHOLD; i++) {
      await recordDestinationCircuitOutcome(client, {
        destinationId: 'd1',
        now,
        success: false,
        failureThreshold: THRESHOLD,
        probeToken: null,
        stateTtlSeconds: STATE_TTL_S,
      });
    }
    const afterCooldown = new Date(now.getTime() + COOLDOWN_MS + 1);
    const admission = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: probeToken,
    });
    return { afterCooldown, admission };
  }

  it('a successful probe closes the circuit and releases the probe lock', async () => {
    const now = new Date();
    const { afterCooldown, admission } = await toHalfOpen(now, 'probe-1');
    expect(admission.probeToken).toBe('probe-1');

    const result = await recordDestinationCircuitOutcome(client, {
      destinationId: 'd1',
      now: afterCooldown,
      success: true,
      failureThreshold: THRESHOLD,
      probeToken: admission.probeToken,
      stateTtlSeconds: STATE_TTL_S,
    });
    expect(result).toEqual({ state: 'closed', transition: 'half_open_to_closed' });

    // The probe lock is released — a fresh admission should be a normal
    // "closed" admission, not another probe.
    const next = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'irrelevant',
    });
    expect(next).toEqual({ allowed: true, state: 'closed', probeToken: null, retryAfterMs: 0 });
  });

  it('a failed probe reopens the circuit and releases the probe lock', async () => {
    const now = new Date();
    const { afterCooldown, admission } = await toHalfOpen(now, 'probe-1');

    const result = await recordDestinationCircuitOutcome(client, {
      destinationId: 'd1',
      now: afterCooldown,
      success: false,
      failureThreshold: THRESHOLD,
      probeToken: admission.probeToken,
      stateTtlSeconds: STATE_TTL_S,
    });
    expect(result).toEqual({ state: 'open', transition: 'half_open_to_open' });

    const rejectedAgain = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: new Date(afterCooldown.getTime() + 1),
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'yet-another',
    });
    expect(rejectedAgain.allowed).toBe(false);
    expect(rejectedAgain.state).toBe('open');
  });

  it('full lifecycle: CLOSED -> OPEN -> HALF_OPEN -> CLOSED', async () => {
    const now = new Date();
    for (let i = 0; i < THRESHOLD; i++) {
      await recordDestinationCircuitOutcome(client, {
        destinationId: 'd1',
        now,
        success: false,
        failureThreshold: THRESHOLD,
        probeToken: null,
        stateTtlSeconds: STATE_TTL_S,
      });
    }
    expect(await getDestinationCircuitState(client, 'd1')).toBe('open');

    const afterCooldown = new Date(now.getTime() + COOLDOWN_MS + 1);
    const admission = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'the-probe',
    });
    expect(admission.allowed).toBe(true);

    await recordDestinationCircuitOutcome(client, {
      destinationId: 'd1',
      now: afterCooldown,
      success: true,
      failureThreshold: THRESHOLD,
      probeToken: admission.probeToken,
      stateTtlSeconds: STATE_TTL_S,
    });
    expect(await getDestinationCircuitState(client, 'd1')).toBe('closed');
  });
});

describe('abortDestinationCircuitProbe', () => {
  async function toHalfOpen(now: Date, probeToken: string) {
    for (let i = 0; i < THRESHOLD; i++) {
      await recordDestinationCircuitOutcome(client, {
        destinationId: 'd1',
        now,
        success: false,
        failureThreshold: THRESHOLD,
        probeToken: null,
        stateTtlSeconds: STATE_TTL_S,
      });
    }
    const afterCooldown = new Date(now.getTime() + COOLDOWN_MS + 1);
    await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: probeToken,
    });
    return afterCooldown;
  }

  it('releases the probe lock without changing circuit state, letting another caller probe immediately', async () => {
    const now = new Date();
    const afterCooldown = await toHalfOpen(now, 'aborted-probe');

    const aborted = await abortDestinationCircuitProbe(client, 'd1', 'aborted-probe');
    expect(aborted).toBe(true);
    expect(await getDestinationCircuitState(client, 'd1')).toBe('half_open'); // unchanged

    const next = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now: afterCooldown,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'new-probe',
    });
    expect(next.allowed).toBe(true);
    expect(next.probeToken).toBe('new-probe');
  });

  it('does not release a lock owned by a different token', async () => {
    const now = new Date();
    await toHalfOpen(now, 'real-probe');

    const aborted = await abortDestinationCircuitProbe(client, 'd1', 'wrong-token');
    expect(aborted).toBe(false);

    const stillBlocked = await admitDestinationCircuit(client, {
      destinationId: 'd1',
      now,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: 'another',
    });
    expect(stillBlocked.allowed).toBe(false);
  });
});

describe('isolation between destinations', () => {
  it('destination A opening does not affect destination B', async () => {
    const now = new Date();
    for (let i = 0; i < THRESHOLD; i++) {
      await recordDestinationCircuitOutcome(client, {
        destinationId: 'a',
        now,
        success: false,
        failureThreshold: THRESHOLD,
        probeToken: null,
        stateTtlSeconds: STATE_TTL_S,
      });
    }
    expect(await getDestinationCircuitState(client, 'a')).toBe('open');
    expect(await getDestinationCircuitState(client, 'b')).toBe('closed');

    const admissionB = await admitDestinationCircuit(client, {
      destinationId: 'b',
      now,
      cooldownMs: COOLDOWN_MS,
      probeLeaseMs: PROBE_LEASE_MS,
      token: randomUUID(),
    });
    expect(admissionB.allowed).toBe(true);
  });
});
