import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider } from '../auth/AuthContext';
import { setApiKey } from '../auth/apiKeyStore';
import { jsonResponse, errorResponse, renderWithProviders } from '../test/renderWithProviders';
import { ReplayButton } from './ReplayButton';

/**
 * `renderWithProviders`'s `rerender` would need the exact same provider
 * tree passed back on every call — this local helper wraps that once so
 * the two navigation-regression tests below can `rerenderAs(nextProps)`
 * and have React reuse the SAME `ReplayButton` fiber (never remounting
 * it), exactly like `DeliveryDetailPage` staying mounted across a
 * `/deliveries/:id` navigation in the real app.
 */
function renderReplayButtonForNavigation(props: { deliveryId: string; status: string }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree = (p: { deliveryId: string; status: string }) => (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <MemoryRouter>
          <ReplayButton deliveryId={p.deliveryId} status={p.status} />
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>
  );
  const utils = render(tree(props));
  return {
    ...utils,
    rerenderAs: (nextProps: { deliveryId: string; status: string }) =>
      utils.rerender(tree(nextProps)),
  };
}

describe('ReplayButton', () => {
  beforeEach(() => {
    setApiKey('rk_test');
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is shown for a failed delivery', () => {
    renderWithProviders(<ReplayButton deliveryId="del_1" status="failed" />);
    expect(screen.getByRole('button', { name: /replay delivery/i })).toBeInTheDocument();
  });

  it('is shown for a dead delivery', () => {
    renderWithProviders(<ReplayButton deliveryId="del_1" status="dead" />);
    expect(screen.getByRole('button', { name: /replay delivery/i })).toBeInTheDocument();
  });

  it('is not rendered for an ineligible status (succeeded)', () => {
    const { container } = renderWithProviders(
      <ReplayButton deliveryId="del_1" status="succeeded" />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('sends a fresh Idempotency-Key header and shows the new delivery on success', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        originalDeliveryId: 'del_1',
        replayDeliveryId: 'del_2',
        status: 'pending',
        idempotent: false,
      }),
    );
    renderWithProviders(<ReplayButton deliveryId="del_1" status="failed" />);

    await userEvent.click(screen.getByRole('button', { name: /replay delivery/i }));

    expect(await screen.findByText(/replay created a new delivery/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /view new delivery/i })).toHaveAttribute(
      'href',
      '/deliveries/del_2',
    );

    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(headers.get('idempotency-key')).toBeTruthy();
  });

  it('shows a backend rejection (409) rather than assuming success', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      errorResponse(409, 'NOT_REPLAYABLE', 'no longer eligible'),
    );
    renderWithProviders(<ReplayButton deliveryId="del_1" status="failed" />);

    await userEvent.click(screen.getByRole('button', { name: /replay delivery/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/no longer eligible/i);
    expect(screen.queryByText(/replay created a new delivery/i)).not.toBeInTheDocument();
  });

  it('handles rate limiting (429) with an operator-facing message', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(errorResponse(429, 'RATE_LIMITED', 'slow down'));
    renderWithProviders(<ReplayButton deliveryId="del_1" status="failed" />);
    await userEvent.click(screen.getByRole('button', { name: /replay delivery/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/rate limited/i);
  });

  it('preserves the idempotency key across a retry after a network failure', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('network error'));
    renderWithProviders(<ReplayButton deliveryId="del_1" status="failed" />);

    await userEvent.click(screen.getByRole('button', { name: /replay delivery/i }));
    await screen.findByRole('alert');
    const firstKey = new Headers(vi.mocked(fetch).mock.calls[0]![1]?.headers).get(
      'idempotency-key',
    );

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        originalDeliveryId: 'del_1',
        replayDeliveryId: 'del_2',
        status: 'pending',
        idempotent: true,
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: /replay delivery/i }));
    await waitFor(() => {
      const secondKey = new Headers(vi.mocked(fetch).mock.calls[1]![1]?.headers).get(
        'idempotency-key',
      );
      expect(secondKey).toBe(firstKey);
    });
  });

  it('never mutates the displayed history — the success view only links to the new delivery', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        originalDeliveryId: 'del_1',
        replayDeliveryId: 'del_2',
        status: 'pending',
        idempotent: false,
      }),
    );
    renderWithProviders(<ReplayButton deliveryId="del_1" status="failed" />);
    await userEvent.click(screen.getByRole('button', { name: /replay delivery/i }));
    expect(await screen.findByText(/history above is unchanged/i)).toBeInTheDocument();
  });

  // Regression coverage for the stale-state bug found in review:
  // `DeliveryDetailPage` stays mounted across a `/deliveries/:id`
  // navigation (only the route param changes), so `ReplayButton` keeps
  // the same component instance across two different deliveries —
  // `rerender` below simulates exactly that (same tree position, new
  // props), unlike a fresh `render`, which would always start clean.
  it('clears a previous delivery’s replay result when navigating to a different delivery', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        originalDeliveryId: 'del_A',
        replayDeliveryId: 'del_A_replay',
        status: 'pending',
        idempotent: false,
      }),
    );
    const { rerenderAs } = renderReplayButtonForNavigation({
      deliveryId: 'del_A',
      status: 'failed',
    });

    await userEvent.click(screen.getByRole('button', { name: /replay delivery/i }));
    expect(await screen.findByText(/replay created a new delivery/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /view new delivery/i })).toHaveAttribute(
      'href',
      '/deliveries/del_A_replay',
    );

    // Navigate to a different, ineligible delivery (e.g. `succeeded`) —
    // the stale "replay created a new delivery" result for A must not
    // keep rendering, and since B itself isn't replay-eligible, nothing
    // renders at all.
    rerenderAs({ deliveryId: 'del_B', status: 'succeeded' });

    expect(screen.queryByText(/replay created a new delivery/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /view new delivery/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /replay delivery/i })).not.toBeInTheDocument();
  });

  it('shows a working Replay action for a new failed/dead delivery after a previous delivery’s replay succeeded', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        originalDeliveryId: 'del_A',
        replayDeliveryId: 'del_A_replay',
        status: 'pending',
        idempotent: false,
      }),
    );
    const { rerenderAs } = renderReplayButtonForNavigation({
      deliveryId: 'del_A',
      status: 'failed',
    });

    await userEvent.click(screen.getByRole('button', { name: /replay delivery/i }));
    expect(await screen.findByText(/replay created a new delivery/i)).toBeInTheDocument();

    // Navigate to a different delivery that is itself eligible for
    // replay (`dead`) — the button must come back, not stay stuck
    // showing A's success result, and clicking it must replay B (del_B),
    // never A.
    rerenderAs({ deliveryId: 'del_B', status: 'dead' });

    expect(screen.queryByText(/replay created a new delivery/i)).not.toBeInTheDocument();
    const replayButton = screen.getByRole('button', { name: /replay delivery/i });
    expect(replayButton).toBeEnabled();

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        originalDeliveryId: 'del_B',
        replayDeliveryId: 'del_B_replay',
        status: 'pending',
        idempotent: false,
      }),
    );
    await userEvent.click(replayButton);

    expect(await screen.findByText(/replay created a new delivery/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /view new delivery/i })).toHaveAttribute(
      'href',
      '/deliveries/del_B_replay',
    );

    const lastCall = vi.mocked(fetch).mock.calls.at(-1)!;
    expect(lastCall[0] as string).toContain('/deliveries/del_B/replay');
  });
});
