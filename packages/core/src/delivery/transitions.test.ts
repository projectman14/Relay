import { describe, expect, it } from 'vitest';

import { InvalidDeliveryTransition } from './errors.js';
import { DEFAULT_RETRY_POLICY, type RetryPolicy } from './retry-policy.js';
import type { DeliverySnapshot } from './snapshot.js';
import {
  claimDelivery,
  createPendingDelivery,
  DEFAULT_LEASE_DURATION_MS,
  expireLease,
  pauseForCircuitOpen,
  recordAttemptResult,
  resumeFromPause,
} from './transitions.js';

const NOW = new Date('2026-01-01T00:00:00.000Z');

function pendingSnapshot(overrides: Partial<DeliverySnapshot> = {}): DeliverySnapshot {
  return {
    status: 'pending',
    attemptCount: 0,
    nextAttemptAt: NOW,
    leaseExpiresAt: null,
    leaseOwner: null,
    completedAt: null,
    ...overrides,
  };
}

function inFlightSnapshot(overrides: Partial<DeliverySnapshot> = {}): DeliverySnapshot {
  return {
    status: 'in_flight',
    attemptCount: 0,
    nextAttemptAt: null,
    leaseExpiresAt: new Date(NOW.getTime() + DEFAULT_LEASE_DURATION_MS),
    leaseOwner: 'worker-1',
    completedAt: null,
    ...overrides,
  };
}

describe('createPendingDelivery', () => {
  it('produces the canonical initial state, immediately schedulable', () => {
    const result = createPendingDelivery({ now: NOW });
    expect(result).toEqual({
      status: 'pending',
      attemptCount: 0,
      nextAttemptAt: NOW,
      leaseExpiresAt: null,
      leaseOwner: null,
      completedAt: null,
    });
  });

  it('can be claimed immediately', () => {
    const created = createPendingDelivery({ now: NOW });
    const claimed = claimDelivery(created, { now: NOW, leaseOwner: 'worker-1' });
    expect(claimed.status).toBe('in_flight');
  });
});

describe('claimDelivery: PENDING -> IN_FLIGHT', () => {
  it('claims a due pending delivery without consuming an attempt', () => {
    const result = claimDelivery(pendingSnapshot(), { now: NOW, leaseOwner: 'worker-1' });

    expect(result.status).toBe('in_flight');
    expect(result.leaseOwner).toBe('worker-1');
    expect(result.leaseExpiresAt?.getTime()).toBe(NOW.getTime() + DEFAULT_LEASE_DURATION_MS);
    expect(result.attemptCount).toBe(0); // claim does not consume an attempt
  });

  it('respects a custom lease duration', () => {
    const result = claimDelivery(pendingSnapshot(), {
      now: NOW,
      leaseOwner: 'worker-1',
      leaseDurationMs: 60_000,
    });
    expect(result.leaseExpiresAt?.getTime()).toBe(NOW.getTime() + 60_000);
  });

  it('rejects claiming before next_attempt_at', () => {
    const future = new Date(NOW.getTime() + 10_000);
    expect(() =>
      claimDelivery(pendingSnapshot({ nextAttemptAt: future }), {
        now: NOW,
        leaseOwner: 'worker-1',
      }),
    ).toThrow(InvalidDeliveryTransition);
  });

  it('rejects an empty leaseOwner', () => {
    expect(() => claimDelivery(pendingSnapshot(), { now: NOW, leaseOwner: '' })).toThrow(
      InvalidDeliveryTransition,
    );
  });

  it.each(['in_flight', 'succeeded', 'failed', 'dead', 'paused'] as const)(
    'rejects claiming a %s delivery',
    (status) => {
      expect(() =>
        claimDelivery(pendingSnapshot({ status }), { now: NOW, leaseOwner: 'worker-1' }),
      ).toThrow(InvalidDeliveryTransition);
    },
  );
});

describe('expireLease: IN_FLIGHT -> PENDING (lease expiry)', () => {
  it('returns the delivery to pending, immediately schedulable', () => {
    const result = expireLease(inFlightSnapshot({ attemptCount: 2 }), { now: NOW });

    expect(result.status).toBe('pending');
    expect(result.nextAttemptAt?.getTime()).toBe(NOW.getTime());
    expect(result.leaseOwner).toBeNull();
    expect(result.leaseExpiresAt).toBeNull();
  });

  it('does NOT increment attemptCount — lease expiry is not an HTTP failure', () => {
    const result = expireLease(inFlightSnapshot({ attemptCount: 2 }), { now: NOW });
    expect(result.attemptCount).toBe(2);
  });

  it.each(['pending', 'succeeded', 'failed', 'dead', 'paused'] as const)(
    'rejects expiring the lease of a %s delivery',
    (status) => {
      expect(() => expireLease(inFlightSnapshot({ status }), { now: NOW })).toThrow(
        InvalidDeliveryTransition,
      );
    },
  );
});

describe('recordAttemptResult: IN_FLIGHT -> SUCCEEDED', () => {
  it('marks the delivery succeeded and consumes an attempt', () => {
    const result = recordAttemptResult(inFlightSnapshot({ attemptCount: 1 }), {
      outcome: { kind: 'success' },
      now: NOW,
      retryPolicy: DEFAULT_RETRY_POLICY,
    });

    expect(result.status).toBe('succeeded');
    expect(result.attemptCount).toBe(2);
    expect(result.completedAt?.getTime()).toBe(NOW.getTime());
    expect(result.nextAttemptAt).toBeNull();
    expect(result.leaseOwner).toBeNull();
    expect(result.leaseExpiresAt).toBeNull();
  });
});

describe('recordAttemptResult: IN_FLIGHT -> FAILED', () => {
  it('marks the delivery failed on a terminal failure, no retry scheduled', () => {
    const result = recordAttemptResult(inFlightSnapshot({ attemptCount: 0 }), {
      outcome: { kind: 'terminal_failure', reason: 'non-retryable response (404)' },
      now: NOW,
      retryPolicy: DEFAULT_RETRY_POLICY,
    });

    expect(result.status).toBe('failed');
    expect(result.attemptCount).toBe(1);
    expect(result.completedAt?.getTime()).toBe(NOW.getTime());
    expect(result.nextAttemptAt).toBeNull();
  });
});

describe('recordAttemptResult: IN_FLIGHT -> PENDING (retryable, attempts remain)', () => {
  it('schedules the next attempt and consumes an attempt', () => {
    const result = recordAttemptResult(inFlightSnapshot({ attemptCount: 0 }), {
      outcome: { kind: 'retryable_failure', reason: '5xx response (503)' },
      now: NOW,
      retryPolicy: DEFAULT_RETRY_POLICY,
      random: () => 0.5,
    });

    expect(result.status).toBe('pending');
    expect(result.attemptCount).toBe(1);
    expect(result.nextAttemptAt?.getTime()).toBe(NOW.getTime() + 5_000); // first backoff step
    expect(result.leaseOwner).toBeNull();
  });
});

describe('recordAttemptResult: IN_FLIGHT -> DEAD (retryable, attempts exhausted)', () => {
  it('marks the delivery dead when the final attempt also fails retryably', () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, maxAttempts: 3 };
    const result = recordAttemptResult(inFlightSnapshot({ attemptCount: 2 }), {
      outcome: { kind: 'retryable_failure', reason: 'timeout' },
      now: NOW,
      retryPolicy: policy,
    });

    expect(result.status).toBe('dead');
    expect(result.attemptCount).toBe(3);
    expect(result.completedAt?.getTime()).toBe(NOW.getTime());
    expect(result.nextAttemptAt).toBeNull();
  });

  it('a DEAD delivery is never produced while attempts remain', () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, maxAttempts: 5 };
    const result = recordAttemptResult(inFlightSnapshot({ attemptCount: 1 }), {
      outcome: { kind: 'retryable_failure', reason: 'timeout' },
      now: NOW,
      retryPolicy: policy,
    });
    expect(result.status).not.toBe('dead');
  });
});

describe('recordAttemptResult preconditions', () => {
  it.each(['pending', 'succeeded', 'failed', 'dead', 'paused'] as const)(
    'rejects recording a result for a %s delivery',
    (status) => {
      expect(() =>
        recordAttemptResult(inFlightSnapshot({ status }), {
          outcome: { kind: 'success' },
          now: NOW,
          retryPolicy: DEFAULT_RETRY_POLICY,
        }),
      ).toThrow(InvalidDeliveryTransition);
    },
  );
});

describe('pauseForCircuitOpen: PENDING -> PAUSED', () => {
  it('pauses a pending delivery', () => {
    const result = pauseForCircuitOpen(pendingSnapshot(), { now: NOW });
    expect(result.status).toBe('paused');
  });

  it.each(['in_flight', 'succeeded', 'failed', 'dead', 'paused'] as const)(
    'rejects pausing a %s delivery',
    (status) => {
      expect(() => pauseForCircuitOpen(pendingSnapshot({ status }), { now: NOW })).toThrow(
        InvalidDeliveryTransition,
      );
    },
  );
});

describe('resumeFromPause: PAUSED -> PENDING', () => {
  it('resumes a paused delivery, immediately schedulable', () => {
    const result = resumeFromPause(pendingSnapshot({ status: 'paused', nextAttemptAt: null }), {
      now: NOW,
    });
    expect(result.status).toBe('pending');
    expect(result.nextAttemptAt?.getTime()).toBe(NOW.getTime());
  });

  it.each(['pending', 'in_flight', 'succeeded', 'failed', 'dead'] as const)(
    'rejects resuming a %s delivery',
    (status) => {
      expect(() => resumeFromPause(pendingSnapshot({ status }), { now: NOW })).toThrow(
        InvalidDeliveryTransition,
      );
    },
  );
});

describe('invalid transitions out of terminal states (docs/07-TESTING.md invariants)', () => {
  it.each(['succeeded', 'failed', 'dead'] as const)(
    'a %s delivery cannot be claimed (SUCCEEDED/FAILED/DEAD -> IN_FLIGHT rejected)',
    (status) => {
      expect(() =>
        claimDelivery(pendingSnapshot({ status }), { now: NOW, leaseOwner: 'worker-1' }),
      ).toThrow(InvalidDeliveryTransition);
    },
  );

  it('a SUCCEEDED delivery cannot become PENDING via lease expiry', () => {
    expect(() => expireLease(inFlightSnapshot({ status: 'succeeded' }), { now: NOW })).toThrow(
      InvalidDeliveryTransition,
    );
  });

  it('a DEAD delivery cannot be automatically retried (no transition produces IN_FLIGHT/PENDING from DEAD)', () => {
    expect(() =>
      claimDelivery(pendingSnapshot({ status: 'dead' }), { now: NOW, leaseOwner: 'worker-1' }),
    ).toThrow(InvalidDeliveryTransition);
    expect(() => resumeFromPause(pendingSnapshot({ status: 'dead' }), { now: NOW })).toThrow(
      InvalidDeliveryTransition,
    );
  });
});

describe('lease semantics invariants', () => {
  it('claiming a delivery never increments attemptCount', () => {
    const result = claimDelivery(pendingSnapshot({ attemptCount: 3 }), {
      now: NOW,
      leaseOwner: 'worker-1',
    });
    expect(result.attemptCount).toBe(3);
  });

  it('a worker crash (lease expiry) is not equivalent to a failed HTTP attempt: attemptCount is preserved and the delivery is schedulable again, not FAILED/DEAD', () => {
    const claimed = claimDelivery(pendingSnapshot({ attemptCount: 0 }), {
      now: NOW,
      leaseOwner: 'worker-1',
    });
    const afterCrash = expireLease(claimed, { now: new Date(NOW.getTime() + 60_000) });

    expect(afterCrash.status).toBe('pending');
    expect(afterCrash.attemptCount).toBe(0);
  });

  it('a successful HTTP execution after reclaiming produces SUCCEEDED with exactly one consumed attempt', () => {
    const claimed = claimDelivery(pendingSnapshot({ attemptCount: 0 }), {
      now: NOW,
      leaseOwner: 'worker-1',
    });
    const afterCrash = expireLease(claimed, { now: new Date(NOW.getTime() + 60_000) });
    const reclaimed = claimDelivery(afterCrash, {
      now: afterCrash.nextAttemptAt!,
      leaseOwner: 'worker-2',
    });
    const succeeded = recordAttemptResult(reclaimed, {
      outcome: { kind: 'success' },
      now: new Date(afterCrash.nextAttemptAt!.getTime() + 1000),
      retryPolicy: DEFAULT_RETRY_POLICY,
    });

    expect(succeeded.status).toBe('succeeded');
    expect(succeeded.attemptCount).toBe(1);
  });

  it('a retryable HTTP execution schedules exactly one next retry', () => {
    const claimed = claimDelivery(pendingSnapshot(), { now: NOW, leaseOwner: 'worker-1' });
    const retried = recordAttemptResult(claimed, {
      outcome: { kind: 'retryable_failure', reason: 'timeout' },
      now: NOW,
      retryPolicy: DEFAULT_RETRY_POLICY,
      random: () => 0.5,
    });

    expect(retried.status).toBe('pending');
    expect(retried.nextAttemptAt).not.toBeNull();
  });
});
