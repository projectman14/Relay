import { describe, expect, it } from 'vitest';

import { extractKeyPrefix, generateApiKey } from './key-format.js';

describe('generateApiKey', () => {
  it('produces a key in the relay_<prefix>_<secret> shape with the documented lengths', () => {
    const { rawKey, keyPrefix } = generateApiKey();
    expect(rawKey.startsWith(`relay_${keyPrefix}_`)).toBe(true);
    expect(keyPrefix).toHaveLength(12);
    expect(rawKey.slice(`relay_${keyPrefix}_`.length)).toHaveLength(43);
  });

  it('never repeats a prefix or secret across many generations', () => {
    const prefixes = new Set<string>();
    const keys = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const { rawKey, keyPrefix } = generateApiKey();
      prefixes.add(keyPrefix);
      keys.add(rawKey);
    }
    expect(prefixes.size).toBe(1000);
    expect(keys.size).toBe(1000);
  });
});

describe('extractKeyPrefix', () => {
  it('round-trips generateApiKey output for many samples, even when the prefix or secret contains an underscore', () => {
    // base64url's alphabet includes '_' — a naive split('_') would break
    // on any key whose prefix/secret happens to contain one. Run enough
    // samples that we're virtually guaranteed to hit that case.
    let sawUnderscoreInPrefix = false;
    for (let i = 0; i < 500; i++) {
      const { rawKey, keyPrefix } = generateApiKey();
      if (keyPrefix.includes('_')) sawUnderscoreInPrefix = true;
      expect(extractKeyPrefix(rawKey)).toBe(keyPrefix);
    }
    expect(sawUnderscoreInPrefix).toBe(true);
  });

  it('extracts the prefix correctly when the secret segment contains an underscore', () => {
    // rest = "AAAAAAAAAAAA" (12 chars) + "_" + secret-with-underscore
    const rawKey = 'relay_AAAAAAAAAAAA_ab_cdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP';
    expect(extractKeyPrefix(rawKey)).toBe('AAAAAAAAAAAA');
  });

  it('returns null for a missing relay_ prefix', () => {
    expect(extractKeyPrefix('notrelay_abc_def')).toBeNull();
  });

  it('returns null for a prefix segment shorter than 12 characters', () => {
    expect(extractKeyPrefix('relay_short_secret')).toBeNull();
  });

  it('returns null when the character after the prefix is not an underscore', () => {
    expect(extractKeyPrefix('relay_AAAAAAAAAAAAXsecretwithoutseparator')).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(extractKeyPrefix('')).toBeNull();
  });
});
