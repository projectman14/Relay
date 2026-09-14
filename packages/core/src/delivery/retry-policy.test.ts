import { describe, expect, it } from 'vitest';

import { InvalidRetryPolicy } from './errors.js';
import {
  applyJitter,
  computeBackoffMs,
  DEFAULT_RETRY_POLICY,
  nextRetryAt,
  type RetryPolicy,
  validateRetryPolicy,
} from './retry-policy.js';

const NOW = new Date('2026-01-01T00:00:00.000Z');

describe('DEFAULT_RETRY_POLICY', () => {
  it('matches the documented schedule (docs/04-DELIVERY-ENGINE.md "Backoff")', () => {
    expect(DEFAULT_RETRY_POLICY.backoffScheduleMs).toEqual([
      5_000, 30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000,
    ]);
    expect(DEFAULT_RETRY_POLICY.maxAttempts).toBe(8);
  });
});

describe('computeBackoffMs', () => {
  it('returns the first-step delay for the first attempt', () => {
    expect(computeBackoffMs(1, DEFAULT_RETRY_POLICY)).toBe(5_000);
  });

  it('returns the second-step delay for the second attempt', () => {
    expect(computeBackoffMs(2, DEFAULT_RETRY_POLICY)).toBe(30_000);
  });

  it('clamps to the last step for attempt numbers beyond the schedule', () => {
    expect(computeBackoffMs(100, DEFAULT_RETRY_POLICY)).toBe(43_200_000);
  });
});

describe('applyJitter', () => {
  it('returns the base value unchanged when random() = 0.5 (midpoint)', () => {
    expect(applyJitter(1000, 0.2, () => 0.5)).toBe(1000);
  });

  it('returns the lower jitter bound when random() = 0', () => {
    expect(applyJitter(1000, 0.2, () => 0)).toBe(800);
  });

  it('returns the upper jitter bound when random() = 1', () => {
    expect(applyJitter(1000, 0.2, () => 1)).toBe(1200);
  });

  it('never returns a negative value', () => {
    expect(applyJitter(10, 1, () => 0)).toBeGreaterThanOrEqual(0);
  });
});

describe('validateRetryPolicy', () => {
  it('accepts the default policy', () => {
    expect(() => validateRetryPolicy(DEFAULT_RETRY_POLICY)).not.toThrow();
  });

  it('rejects a non-positive maxAttempts', () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, maxAttempts: 0 };
    expect(() => validateRetryPolicy(policy)).toThrow(InvalidRetryPolicy);
  });

  it('rejects an empty backoff schedule', () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, backoffScheduleMs: [] };
    expect(() => validateRetryPolicy(policy)).toThrow(InvalidRetryPolicy);
  });

  it('rejects a negative backoff step', () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, backoffScheduleMs: [-1] };
    expect(() => validateRetryPolicy(policy)).toThrow(InvalidRetryPolicy);
  });

  it('rejects a jitterRatio outside [0, 1]', () => {
    expect(() => validateRetryPolicy({ ...DEFAULT_RETRY_POLICY, jitterRatio: 1.5 })).toThrow(
      InvalidRetryPolicy,
    );
    expect(() => validateRetryPolicy({ ...DEFAULT_RETRY_POLICY, jitterRatio: -0.1 })).toThrow(
      InvalidRetryPolicy,
    );
  });

  it('rejects a negative maxRetryAfterMs', () => {
    expect(() => validateRetryPolicy({ ...DEFAULT_RETRY_POLICY, maxRetryAfterMs: -1 })).toThrow(
      InvalidRetryPolicy,
    );
  });
});

describe('nextRetryAt', () => {
  it('computes the first retry using the first backoff step (deterministic random)', () => {
    const result = nextRetryAt({
      attemptNumber: 1,
      now: NOW,
      policy: DEFAULT_RETRY_POLICY,
      random: () => 0.5, // midpoint -> no jitter adjustment
    });
    expect(result.getTime()).toBe(NOW.getTime() + 5_000);
  });

  it('computes a later retry using the corresponding backoff step', () => {
    const result = nextRetryAt({
      attemptNumber: 3,
      now: NOW,
      policy: DEFAULT_RETRY_POLICY,
      random: () => 0.5,
    });
    expect(result.getTime()).toBe(NOW.getTime() + 120_000);
  });

  it('is deterministic given the same inputs', () => {
    const input = {
      attemptNumber: 2,
      now: NOW,
      policy: DEFAULT_RETRY_POLICY,
      random: () => 0.3,
    };
    expect(nextRetryAt(input).getTime()).toBe(nextRetryAt(input).getTime());
  });

  it('honors a bounded Retry-After value over the computed backoff', () => {
    const result = nextRetryAt({
      attemptNumber: 1,
      now: NOW,
      policy: DEFAULT_RETRY_POLICY,
      retryAfterMs: 15_000,
      random: () => 0.5,
    });
    expect(result.getTime()).toBe(NOW.getTime() + 15_000);
  });

  it('clamps a Retry-After value exceeding the policy bound', () => {
    const result = nextRetryAt({
      attemptNumber: 1,
      now: NOW,
      policy: DEFAULT_RETRY_POLICY,
      retryAfterMs: DEFAULT_RETRY_POLICY.maxRetryAfterMs * 10,
    });
    expect(result.getTime()).toBe(NOW.getTime() + DEFAULT_RETRY_POLICY.maxRetryAfterMs);
  });

  it('throws for a structurally invalid policy', () => {
    const invalidPolicy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, maxAttempts: 0 };
    expect(() => nextRetryAt({ attemptNumber: 1, now: NOW, policy: invalidPolicy })).toThrow(
      InvalidRetryPolicy,
    );
  });

  it('always produces a bounded next execution time (invariant)', () => {
    for (let attempt = 1; attempt <= 20; attempt++) {
      const result = nextRetryAt({
        attemptNumber: attempt,
        now: NOW,
        policy: DEFAULT_RETRY_POLICY,
      });
      const deltaMs = result.getTime() - NOW.getTime();
      expect(deltaMs).toBeGreaterThanOrEqual(0);
      expect(deltaMs).toBeLessThanOrEqual(DEFAULT_RETRY_POLICY.maxRetryAfterMs);
    }
  });
});
