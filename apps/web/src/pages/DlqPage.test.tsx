import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setApiKey } from '../auth/apiKeyStore';
import { errorResponse, jsonResponse, renderWithProviders } from '../test/renderWithProviders';
import { DlqPage } from './DlqPage';

function deadEntry(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    deliveryId: 'del_dead_1',
    eventId: 'evt_1',
    sourceId: 'src_1',
    destinationId: 'dest_1',
    destinationName: 'orders-webhook',
    destinationUrl: 'https://example.com/hook',
    status: 'dead',
    attemptCount: 5,
    createdAt: '2026-01-01T00:00:00.000Z',
    completedAt: null,
    replayedFrom: null,
    lastAttempt: {
      attemptNumber: 5,
      startedAt: '2026-01-01T00:05:00.000Z',
      statusCode: 500,
      error: 'boom',
    },
    ...overrides,
  };
}

describe('DlqPage', () => {
  beforeEach(() => {
    setApiKey('rk_test');
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows a loading state', () => {
    vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {}));
    renderWithProviders(<DlqPage />);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('renders dead letter entries linking to their delivery', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ entries: [deadEntry()], nextCursor: null }),
    );
    renderWithProviders(<DlqPage />);
    const link = await screen.findByRole('link', { name: 'del_dead_1' });
    expect(link).toHaveAttribute('href', '/deliveries/del_dead_1');
  });

  it('shows an empty state when nothing matches', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ entries: [], nextCursor: null }));
    renderWithProviders(<DlqPage />);
    expect(await screen.findByText(/no dead deliveries/i)).toBeInTheDocument();
  });

  it('shows an error state on API failure', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(errorResponse(500, 'INTERNAL', 'dlq unavailable'));
    renderWithProviders(<DlqPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('dlq unavailable');
  });

  it('applies destination/source filters as server-side query params', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ entries: [], nextCursor: null }));
    renderWithProviders(<DlqPage />);
    await screen.findByText(/no dead deliveries/i);

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ entries: [deadEntry()], nextCursor: null }),
    );
    await userEvent.type(screen.getByLabelText(/destination id/i), 'dest_1');
    await userEvent.click(screen.getByRole('button', { name: /apply filters/i }));

    await waitFor(() => {
      const lastCall = vi.mocked(fetch).mock.calls.at(-1)!;
      expect(lastCall[0] as string).toContain('destinationId=dest_1');
    });
  });

  it('never fetches beyond the server-provided cursor', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ entries: [deadEntry({ deliveryId: 'd1' })], nextCursor: null }),
    );
    renderWithProviders(<DlqPage />);
    await screen.findByText('d1');
    expect(screen.queryByRole('button', { name: /load more/i })).not.toBeInTheDocument();
  });
});
