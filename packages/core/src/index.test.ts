import { describe, expect, it } from 'vitest';

import { RELAY_CORE_PACKAGE } from './index.js';

describe('@relay/core', () => {
  it('exposes its package identity', () => {
    expect(RELAY_CORE_PACKAGE).toBe('@relay/core');
  });
});
