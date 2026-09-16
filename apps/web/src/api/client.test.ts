import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearApiKey, setApiKey } from '../auth/apiKeyStore';
import { errorResponse, jsonResponse } from '../test/renderWithProviders';
import { apiFetch } from './client';
import { ApiError } from './types';

describe('apiFetch', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('attaches the API key as a Bearer authorization header, never in the URL', async () => {
    setApiKey('rk_test_secret');
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiFetch('/api/v1/deliveries');

    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url as string).not.toContain('rk_test_secret');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer rk_test_secret');
  });

  it('sends no authorization header when unauthenticated', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ ok: true }));
    await apiFetch('/api/v1/deliveries');
    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(headers.has('authorization')).toBe(false);
  });

  it('throws ApiError with the parsed code/message on failure', async () => {
    setApiKey('rk_test_secret');
    vi.mocked(fetch).mockResolvedValueOnce(
      errorResponse(404, 'DELIVERY_NOT_FOUND', 'Delivery not found'),
    );

    await expect(apiFetch('/api/v1/deliveries/does-not-exist')).rejects.toMatchObject({
      status: 404,
      code: 'DELIVERY_NOT_FOUND',
    });
  });

  it('clears the stored API key on a 401 response', async () => {
    setApiKey('rk_test_secret');
    vi.mocked(fetch).mockResolvedValueOnce(errorResponse(401, 'UNAUTHENTICATED', 'invalid key'));

    await expect(apiFetch('/api/v1/deliveries')).rejects.toBeInstanceOf(ApiError);
    expect(sessionStorage.getItem('relay.apiKey')).toBeNull();
  });

  it('never includes the API key in a thrown error object', async () => {
    setApiKey('rk_test_secret');
    vi.mocked(fetch).mockResolvedValueOnce(errorResponse(500, 'INTERNAL', 'boom'));

    try {
      await apiFetch('/api/v1/deliveries');
      throw new Error('expected apiFetch to throw');
    } catch (err) {
      expect(JSON.stringify(err)).not.toContain('rk_test_secret');
      expect(String((err as Error).message)).not.toContain('rk_test_secret');
    }
  });
});
