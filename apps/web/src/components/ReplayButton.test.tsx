import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setApiKey } from '../auth/apiKeyStore';
import { jsonResponse, errorResponse, renderWithProviders } from '../test/renderWithProviders';
import { ReplayButton } from './ReplayButton';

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
});
