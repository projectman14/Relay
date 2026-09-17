import { QueryClient } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearApiKey, setApiKey } from '../auth/apiKeyStore';
import { useEventStream } from './useEventStream';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor(public url: string | URL) {
    MockWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.onclose?.();
  }
  triggerOpen() {
    this.onopen?.();
  }
  triggerMessage(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

describe('useEventStream', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });
  afterEach(() => {
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('creates exactly one connection for a mounted authenticated instance', () => {
    setApiKey('rk_test');
    const queryClient = new QueryClient();
    renderHook(() => useEventStream(queryClient));
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('does not connect when unauthenticated, and reports "offline"', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useEventStream(queryClient));
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(result.current).toBe('offline');
  });

  it('invalidates delivery/dlq/overview queries when a delivery event arrives', async () => {
    setApiKey('rk_test');
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    renderHook(() => useEventStream(queryClient));
    const socket = MockWebSocket.instances[0]!;
    socket.triggerOpen();
    socket.triggerMessage({
      version: 1,
      type: 'delivery.failed',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: {
        id: 'del_1',
        eventId: 'evt_1',
        sourceId: 'src_1',
        destinationId: 'dest_1',
        status: 'failed',
        attemptCount: 1,
      },
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['deliveries'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dlq'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['delivery', 'del_1'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['overview'] });
    });
  });

  it('closes the connection on unmount', () => {
    setApiKey('rk_test');
    const queryClient = new QueryClient();
    const { unmount } = renderHook(() => useEventStream(queryClient));
    const socket = MockWebSocket.instances[0]!;
    const closeSpy = vi.spyOn(socket, 'close');
    unmount();
    expect(closeSpy).toHaveBeenCalled();
  });
});
