import { afterEach, describe, expect, it, vi } from 'vitest';

import { clearApiKey, getApiKey, setApiKey, subscribeApiKey } from './apiKeyStore';

describe('apiKeyStore', () => {
  afterEach(() => {
    clearApiKey();
  });

  it('returns null when no key is stored', () => {
    expect(getApiKey()).toBeNull();
  });

  it('persists and retrieves a key via sessionStorage', () => {
    setApiKey('rk_test_abc123');
    expect(getApiKey()).toBe('rk_test_abc123');
    expect(sessionStorage.getItem('relay.apiKey')).toBe('rk_test_abc123');
  });

  it('never persists the key to localStorage', () => {
    setApiKey('rk_test_abc123');
    expect(localStorage.getItem('relay.apiKey')).toBeNull();
  });

  it('clears the key', () => {
    setApiKey('rk_test_abc123');
    clearApiKey();
    expect(getApiKey()).toBeNull();
  });

  it('notifies subscribers on set and clear', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeApiKey(listener);

    setApiKey('rk_test_abc123');
    expect(listener).toHaveBeenCalledWith('rk_test_abc123');

    clearApiKey();
    expect(listener).toHaveBeenCalledWith(null);

    unsubscribe();
    setApiKey('rk_another');
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
