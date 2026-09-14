import { describe, expect, it } from 'vitest';

import { parseRetryAfter } from './retry-after.js';

const NOW = new Date('2026-01-01T00:00:00.000Z');
const MAX_DELAY_MS = 3_600_000; // 1h

describe('parseRetryAfter', () => {
  it('parses delta-seconds', () => {
    expect(parseRetryAfter('120', NOW, MAX_DELAY_MS)).toBe(120_000);
  });

  it('parses an HTTP-date in the future', () => {
    const future = new Date(NOW.getTime() + 60_000).toUTCString();
    expect(parseRetryAfter(future, NOW, MAX_DELAY_MS)).toBe(60_000);
  });

  it('clamps a delta-seconds value exceeding the maximum delay', () => {
    expect(parseRetryAfter('99999', NOW, MAX_DELAY_MS)).toBe(MAX_DELAY_MS);
  });

  it('clamps an HTTP-date far in the future to the maximum delay', () => {
    const farFuture = new Date(NOW.getTime() + 999_999_999).toUTCString();
    expect(parseRetryAfter(farFuture, NOW, MAX_DELAY_MS)).toBe(MAX_DELAY_MS);
  });

  it('returns null for an HTTP-date in the past', () => {
    const past = new Date(NOW.getTime() - 60_000).toUTCString();
    expect(parseRetryAfter(past, NOW, MAX_DELAY_MS)).toBeNull();
  });

  it('returns null for a garbage value', () => {
    expect(parseRetryAfter('not-a-valid-value', NOW, MAX_DELAY_MS)).toBeNull();
  });

  it('returns null for a negative delta-seconds value (not matched as digits)', () => {
    expect(parseRetryAfter('-5', NOW, MAX_DELAY_MS)).toBeNull();
  });

  it('returns 0 for a zero delta-seconds value', () => {
    expect(parseRetryAfter('0', NOW, MAX_DELAY_MS)).toBe(0);
  });

  it('returns null when the header is absent', () => {
    expect(parseRetryAfter(null, NOW, MAX_DELAY_MS)).toBeNull();
    expect(parseRetryAfter(undefined, NOW, MAX_DELAY_MS)).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(parseRetryAfter('', NOW, MAX_DELAY_MS)).toBeNull();
    expect(parseRetryAfter('   ', NOW, MAX_DELAY_MS)).toBeNull();
  });
});
