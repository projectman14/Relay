import { describe, expect, it } from 'vitest';

import { getVerifierForProvider, SUPPORTED_PROVIDERS } from './index.js';

describe('SUPPORTED_PROVIDERS', () => {
  it('is exactly the set of providers getVerifierForProvider actually resolves', () => {
    for (const provider of SUPPORTED_PROVIDERS) {
      expect(getVerifierForProvider(provider)).not.toBeNull();
    }
  });

  it('currently contains only "generic" — named-provider schemes remain unimplemented', () => {
    expect(SUPPORTED_PROVIDERS).toEqual(['generic']);
  });
});

describe('getVerifierForProvider', () => {
  it('returns null for an unimplemented named provider', () => {
    expect(getVerifierForProvider('stripe')).toBeNull();
  });

  it('returns null for an arbitrary unrecognized string', () => {
    expect(getVerifierForProvider('totally-made-up-provider')).toBeNull();
  });
});
