import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setApiKey } from '../auth/apiKeyStore';
import { errorResponse, jsonResponse, renderWithProviders } from '../test/renderWithProviders';
import { ApiKeysPage } from './ApiKeysPage';

function keySummary(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'key_1',
    name: 'ci-runner',
    keyPrefix: 'rk_abcd',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    rotatedTo: null,
    status: 'active',
    ...overrides,
  };
}

function spyOnConfirm() {
  return vi.spyOn(window, 'confirm').mockReturnValue(true);
}

describe('ApiKeysPage', () => {
  let confirmSpy: ReturnType<typeof spyOnConfirm>;

  beforeEach(() => {
    setApiKey('rk_test');
    vi.stubGlobal('fetch', vi.fn());
    confirmSpy = spyOnConfirm();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists existing keys with only safe metadata, never a plaintext secret', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ keys: [keySummary()], nextCursor: null }),
    );
    renderWithProviders(<ApiKeysPage />);
    expect(await screen.findByText('ci-runner')).toBeInTheDocument();
    expect(screen.getByText('rk_abcd…')).toBeInTheDocument();
    expect(screen.queryByText(/rk_abcd[a-z0-9]{10,}/)).not.toBeInTheDocument();
  });

  it('shows an empty state with no keys', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ keys: [], nextCursor: null }));
    renderWithProviders(<ApiKeysPage />);
    expect(await screen.findByText(/no api keys yet/i)).toBeInTheDocument();
  });

  it('shows an error state on list failure', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(errorResponse(500, 'INTERNAL', 'keys unavailable'));
    renderWithProviders(<ApiKeysPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('keys unavailable');
  });

  it('reveals the plaintext key exactly once on creation, with a copy action', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ keys: [], nextCursor: null }));
    renderWithProviders(<ApiKeysPage />);
    await screen.findByText(/no api keys yet/i);

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        id: 'key_2',
        name: 'new-key',
        key: 'rk_live_supersecretvalue',
        keyPrefix: 'rk_live',
        expiresAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    await userEvent.type(screen.getByLabelText(/new key name/i), 'new-key');
    await userEvent.click(screen.getByRole('button', { name: /create key/i }));

    expect(await screen.findByText('rk_live_supersecretvalue')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy key/i })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /saved this key/i }));
    expect(screen.queryByText('rk_live_supersecretvalue')).not.toBeInTheDocument();
  });

  it('revokes a key after explicit confirmation', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ keys: [keySummary()], nextCursor: null }),
    );
    renderWithProviders(<ApiKeysPage />);
    await screen.findByText('ci-runner');

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ id: 'key_1', status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z' }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ keys: [keySummary({ status: 'revoked' })], nextCursor: null }),
    );
    await userEvent.click(screen.getByRole('button', { name: /revoke/i }));

    expect(confirmSpy).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('revoked')).toBeInTheDocument());
  });

  it('rotating a key reveals the new plaintext key once, old key stays listed as active until separately revoked', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ keys: [keySummary()], nextCursor: null }),
    );
    renderWithProviders(<ApiKeysPage />);
    await screen.findByText('ci-runner');

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        oldApiKeyId: 'key_1',
        oldKeyStatus: 'active',
        newKey: {
          id: 'key_3',
          name: 'ci-runner',
          key: 'rk_live_rotatedvalue',
          keyPrefix: 'rk_new1',
          expiresAt: null,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        keys: [keySummary(), keySummary({ id: 'key_3', keyPrefix: 'rk_new1' })],
        nextCursor: null,
      }),
    );

    await userEvent.click(screen.getByRole('button', { name: /rotate/i }));

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('stays active'));
    expect(await screen.findByText('rk_live_rotatedvalue')).toBeInTheDocument();
  });
});
