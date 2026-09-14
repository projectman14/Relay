import { describe, expect, it } from 'vitest';

import {
  CLOSED_CIRCUIT,
  DEFAULT_CIRCUIT_BREAKER_POLICY,
  evaluateCircuitCooldown,
  recordCircuitFailure,
  recordCircuitSuccess,
  type CircuitBreakerSnapshot,
} from './circuit-breaker.js';
import { InvalidCircuitTransition } from './errors.js';

const NOW = new Date('2026-01-01T00:00:00.000Z');

describe('recordCircuitFailure: CLOSED -> OPEN', () => {
  it('opens the circuit once the failure threshold is reached', () => {
    const result = recordCircuitFailure(CLOSED_CIRCUIT, DEFAULT_CIRCUIT_BREAKER_POLICY, {
      now: NOW,
      consecutiveFailures: DEFAULT_CIRCUIT_BREAKER_POLICY.failureThreshold,
    });
    expect(result).toEqual({ state: 'open', openedAt: NOW });
  });

  it('stays closed below the failure threshold', () => {
    const result = recordCircuitFailure(CLOSED_CIRCUIT, DEFAULT_CIRCUIT_BREAKER_POLICY, {
      now: NOW,
      consecutiveFailures: DEFAULT_CIRCUIT_BREAKER_POLICY.failureThreshold - 1,
    });
    expect(result.state).toBe('closed');
  });
});

describe('evaluateCircuitCooldown: OPEN -> HALF_OPEN', () => {
  const openedAt = NOW;
  const open: CircuitBreakerSnapshot = { state: 'open', openedAt };

  it('transitions to half_open once the cooldown has elapsed', () => {
    const after = new Date(openedAt.getTime() + DEFAULT_CIRCUIT_BREAKER_POLICY.cooldownMs);
    const result = evaluateCircuitCooldown(open, DEFAULT_CIRCUIT_BREAKER_POLICY, after);
    expect(result.state).toBe('half_open');
  });

  it('stays open before the cooldown has elapsed', () => {
    const before = new Date(openedAt.getTime() + DEFAULT_CIRCUIT_BREAKER_POLICY.cooldownMs - 1);
    const result = evaluateCircuitCooldown(open, DEFAULT_CIRCUIT_BREAKER_POLICY, before);
    expect(result.state).toBe('open');
  });

  it('is a no-op for a closed circuit', () => {
    const result = evaluateCircuitCooldown(CLOSED_CIRCUIT, DEFAULT_CIRCUIT_BREAKER_POLICY, NOW);
    expect(result).toEqual(CLOSED_CIRCUIT);
  });
});

describe('recordCircuitSuccess: HALF_OPEN -> CLOSED (successful probe)', () => {
  it('closes the circuit on a successful half-open probe', () => {
    const halfOpen: CircuitBreakerSnapshot = { state: 'half_open', openedAt: NOW };
    const result = recordCircuitSuccess(halfOpen);
    expect(result).toEqual(CLOSED_CIRCUIT);
  });

  it('is a no-op for an already-closed circuit', () => {
    expect(recordCircuitSuccess(CLOSED_CIRCUIT)).toEqual(CLOSED_CIRCUIT);
  });
});

describe('recordCircuitFailure: HALF_OPEN -> OPEN (failed probe)', () => {
  it('reopens the circuit on a failed half-open probe', () => {
    const halfOpen: CircuitBreakerSnapshot = { state: 'half_open', openedAt: NOW };
    const failedAt = new Date(NOW.getTime() + 1000);
    const result = recordCircuitFailure(halfOpen, DEFAULT_CIRCUIT_BREAKER_POLICY, {
      now: failedAt,
      consecutiveFailures: 1,
    });
    expect(result).toEqual({ state: 'open', openedAt: failedAt });
  });
});

describe('invalid transitions while open', () => {
  const open: CircuitBreakerSnapshot = { state: 'open', openedAt: NOW };

  it('rejects recording a failure while open', () => {
    expect(() =>
      recordCircuitFailure(open, DEFAULT_CIRCUIT_BREAKER_POLICY, {
        now: NOW,
        consecutiveFailures: 1,
      }),
    ).toThrow(InvalidCircuitTransition);
  });

  it('rejects recording a success while open', () => {
    expect(() => recordCircuitSuccess(open)).toThrow(InvalidCircuitTransition);
  });
});

describe('full lifecycle (deterministic given the same inputs)', () => {
  it('CLOSED -> OPEN -> HALF_OPEN -> CLOSED', () => {
    const opened = recordCircuitFailure(CLOSED_CIRCUIT, DEFAULT_CIRCUIT_BREAKER_POLICY, {
      now: NOW,
      consecutiveFailures: DEFAULT_CIRCUIT_BREAKER_POLICY.failureThreshold,
    });
    expect(opened.state).toBe('open');

    const afterCooldown = new Date(NOW.getTime() + DEFAULT_CIRCUIT_BREAKER_POLICY.cooldownMs);
    const halfOpen = evaluateCircuitCooldown(opened, DEFAULT_CIRCUIT_BREAKER_POLICY, afterCooldown);
    expect(halfOpen.state).toBe('half_open');

    const closed = recordCircuitSuccess(halfOpen);
    expect(closed).toEqual(CLOSED_CIRCUIT);
  });

  it('CLOSED -> OPEN -> HALF_OPEN -> OPEN (failed probe)', () => {
    const opened = recordCircuitFailure(CLOSED_CIRCUIT, DEFAULT_CIRCUIT_BREAKER_POLICY, {
      now: NOW,
      consecutiveFailures: DEFAULT_CIRCUIT_BREAKER_POLICY.failureThreshold,
    });
    const afterCooldown = new Date(NOW.getTime() + DEFAULT_CIRCUIT_BREAKER_POLICY.cooldownMs);
    const halfOpen = evaluateCircuitCooldown(opened, DEFAULT_CIRCUIT_BREAKER_POLICY, afterCooldown);

    const reopened = recordCircuitFailure(halfOpen, DEFAULT_CIRCUIT_BREAKER_POLICY, {
      now: afterCooldown,
      consecutiveFailures: 1,
    });
    expect(reopened).toEqual({ state: 'open', openedAt: afterCooldown });
  });
});
