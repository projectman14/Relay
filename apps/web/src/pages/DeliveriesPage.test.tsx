import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setApiKey } from '../auth/apiKeyStore';
import { errorResponse, jsonResponse, renderWithProviders } from '../test/renderWithProviders';
import { DeliveriesPage } from './DeliveriesPage';

function delivery(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    deliveryId: 'del_1',
    eventId: 'evt_1',
    sourceId: 'src_1',
    destinationId: 'dest_1',
    destinationName: 'orders-webhook',
    destinationUrl: 'https://example.com/hook',
    status: 'succeeded',
    attemptCount: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    replayedFrom: null,
    lastAttempt: {
      attemptNumber: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
      statusCode: 200,
      error: null,
    },
    ...overrides,
  };
}

describe('DeliveriesPage', () => {
  beforeEach(() => {
    setApiKey('rk_test');
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows a loading state before data arrives', () => {
    vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {}));
    renderWithProviders(<DeliveriesPage />);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('renders a list of deliveries, newest first as returned by the API', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        deliveries: [delivery({ deliveryId: 'del_1' }), delivery({ deliveryId: 'del_2' })],
        nextCursor: null,
      }),
    );
    renderWithProviders(<DeliveriesPage />);

    expect(await screen.findByText('del_1')).toBeInTheDocument();
    expect(screen.getByText('del_2')).toBeInTheDocument();
  });

  it('shows an empty state when there are no deliveries', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ deliveries: [], nextCursor: null }));
    renderWithProviders(<DeliveriesPage />);
    expect(await screen.findByText(/no deliveries found/i)).toBeInTheDocument();
  });

  it('shows an error state with retry on API failure', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(errorResponse(500, 'INTERNAL', 'server exploded'));
    renderWithProviders(<DeliveriesPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('server exploded');

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ deliveries: [delivery()], nextCursor: null }),
    );
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText('del_1')).toBeInTheDocument();
  });

  it('loads the next page via the server-provided cursor, not client-side slicing', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        deliveries: [delivery({ deliveryId: 'del_page1' })],
        nextCursor: 'cursor_abc',
      }),
    );
    renderWithProviders(<DeliveriesPage />);
    expect(await screen.findByText('del_page1')).toBeInTheDocument();

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ deliveries: [delivery({ deliveryId: 'del_page2' })], nextCursor: null }),
    );
    await userEvent.click(screen.getByRole('button', { name: /load more/i }));

    await waitFor(() => {
      const lastCall = vi.mocked(fetch).mock.calls.at(-1)!;
      expect(lastCall[0] as string).toContain('cursor=cursor_abc');
    });
    expect(await screen.findByText('del_page2')).toBeInTheDocument();
    // "Load more" disappears once nextCursor is null — never fetches
    // beyond what the server says exists.
    expect(screen.queryByRole('button', { name: /load more/i })).not.toBeInTheDocument();
  });
});
