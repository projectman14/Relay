import { describe, expect, it } from 'vitest';

import { generateUlid } from './ulid.js';

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function fixedRandomBytes(fill: number): () => Uint8Array {
  return () => new Uint8Array(10).fill(fill);
}

describe('generateUlid', () => {
  it('produces a 26-character Crockford-base32 string', () => {
    const id = generateUlid(new Date('2026-01-01T00:00:00.000Z'), fixedRandomBytes(0x42));
    expect(id).toHaveLength(26);
    expect(id).toMatch(ULID_PATTERN);
  });

  it('is deterministic given the same time and randomness', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const a = generateUlid(now, fixedRandomBytes(7));
    const b = generateUlid(now, fixedRandomBytes(7));
    expect(a).toBe(b);
  });

  it('is lexicographically sortable by time (same randomness)', () => {
    const earlier = generateUlid(new Date('2026-01-01T00:00:00.000Z'), fixedRandomBytes(0));
    const later = generateUlid(new Date('2026-01-01T00:00:01.000Z'), fixedRandomBytes(0));
    expect(earlier < later).toBe(true);
  });

  it('produces different ids for different randomness at the same time', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const a = generateUlid(now, fixedRandomBytes(1));
    const b = generateUlid(now, fixedRandomBytes(2));
    expect(a).not.toBe(b);
  });

  it('throws if fewer than 10 random bytes are supplied', () => {
    expect(() => generateUlid(new Date(), () => new Uint8Array(5))).toThrow();
  });
});
