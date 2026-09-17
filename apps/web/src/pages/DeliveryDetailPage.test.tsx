import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';

import { setApiKey } from '../auth/apiKeyStore';
import { errorResponse, jsonResponse, renderWithProviders } from '../test/renderWithProviders';
import { DeliveryDetailPage } from './DeliveryDetailPage';

const DETAIL_RESPONSE = {
  delivery: {
    id: 'del_1',
    eventId: 'evt_1',
    destinationId: 'dest_1',
    status: 'failed',
    attemptCount: 2,
    nextAttemptAt: '2026-01-01T01:00:00.000Z',
    leaseOwner: null,
    leaseExpiresAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    completedAt: null,
    replayedFrom: null,
  },
  event: {
    id: 'evt_1',
    receivedAt: '2026-01-01T00:00:00.000Z',
    method: 'POST',
    contentType: 'application/json',
    bodySize: 42,
    signatureValid: true,
    headers: {},
  },
  destination: {
    id: 'dest_1',
    name: 'orders-webhook',
    type: 'http',
    url: 'https://example.com/hook',
    maxConcurrency: 5,
    rateLimitRps: null,
    circuitState: 'closed',
    disabledAt: null,
  },
};

const ATTEMPTS_RESPONSE = {
  attempts: [
    {
      id: 'att_1',
      attemptNumber: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 120,
      statusCode: 500,
      responseHeaders: { 'content-type': 'text/plain' },
      responseBody: btoa('server error'),
      responseBodyTruncated: false,
      error: 'unexpected status',
    },
  ],
  nextCursor: null,
};

function renderDetail(id = 'del_1') {
  return renderWithProviders(
    <Routes>
      <Route path="/deliveries/:id" element={<DeliveryDetailPage />} />
    </Routes>,
    { route: `/deliveries/${id}` },
  );
}

function textBody(text: string, contentType = 'application/json'): Response {
  return new Response(text, { status: 200, headers: { 'content-type': contentType } });
}

/**
 * The detail/attempts/payload queries all fire in parallel on mount, so a
 * plain queue of `mockResolvedValueOnce` calls is order-dependent and
 * flaky. Route by URL instead, matching how the real API distinguishes
 * these three endpoints.
 */
function mockRoutes(routes: {
  detail?: Response | (() => Response);
  attempts?: Response | (() => Response);
  payload?: Response | (() => Response);
}) {
  vi.mocked(fetch).mockImplementation((input) => {
    const url = input as string;
    const resolve = (r: Response | (() => Response) | undefined) =>
      Promise.resolve(
        typeof r === 'function' ? r() : (r ?? errorResponse(500, 'UNMOCKED', 'no mock')),
      );
    if (url.includes('/payload')) return resolve(routes.payload);
    if (url.includes('/attempts')) return resolve(routes.attempts);
    return resolve(routes.detail);
  });
}

describe('DeliveryDetailPage', () => {
  beforeEach(() => {
    setApiKey('rk_test');
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads and renders delivery, attempts, and payload', async () => {
    mockRoutes({
      detail: () => jsonResponse(DETAIL_RESPONSE),
      payload: () => textBody('{"order_id":"o_1"}'),
      attempts: () => jsonResponse(ATTEMPTS_RESPONSE),
    });

    renderDetail();

    expect(await screen.findByText('del_1')).toBeInTheDocument();
    expect(screen.getByText('failed')).toBeInTheDocument();
    expect(await screen.findByText(/order_id/)).toBeInTheDocument();
    expect(await screen.findByText('Attempt #1')).toBeInTheDocument();
    expect(screen.getByText('HTTP 500')).toBeInTheDocument();
  });

  it('shows a 404 error state for a missing delivery', async () => {
    mockRoutes({ detail: () => errorResponse(404, 'DELIVERY_NOT_FOUND', 'not found') });
    renderDetail('does-not-exist');
    expect(await screen.findByRole('alert')).toHaveTextContent('not found');
  });

  it('marks a truncated response body as truncated, never reconstructing the missing part', async () => {
    mockRoutes({
      detail: () => jsonResponse(DETAIL_RESPONSE),
      payload: () => textBody('{}'),
      attempts: () =>
        jsonResponse({
          attempts: [{ ...ATTEMPTS_RESPONSE.attempts[0], responseBodyTruncated: true }],
          nextCursor: null,
        }),
    });
    renderDetail();
    const matches = await screen.findAllByText(/response body \(truncated\)/i);
    expect(matches.length).toBeGreaterThan(0);
  });

  it('never renders a webhook payload containing HTML/script as live markup (XSS safety)', async () => {
    const maliciousPayload = '<img src=x onerror="window.__xss = true">';
    mockRoutes({
      detail: () => jsonResponse(DETAIL_RESPONSE),
      payload: () => textBody(maliciousPayload, 'text/plain'),
      attempts: () => jsonResponse({ attempts: [], nextCursor: null }),
    });

    renderDetail();

    await waitFor(() => {
      expect(screen.getByText(maliciousPayload)).toBeInTheDocument();
    });
    // Rendered as literal text inside a <pre>, never parsed as an <img> tag.
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect((window as unknown as { __xss?: boolean }).__xss).toBeUndefined();
  });
});
