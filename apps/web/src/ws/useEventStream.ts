import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { getApiKey, subscribeApiKey } from '../auth/apiKeyStore';
import type { DeliveryWsEvent } from '../api/types';
import { EventStream, type ConnectionStatus } from './eventStream';

/**
 * The WebSocket event is a best-effort notification, never authoritative
 * state — it only tells React Query what to refetch; the refetched REST
 * response is what the UI actually renders (docs/05-API.md "WebSocket";
 * task instruction "WS notification -> invalidate -> REST refetch").
 * This function never writes delivery data into the cache itself.
 */
export function invalidateForDeliveryEvent(queryClient: QueryClient, event: DeliveryWsEvent): void {
  void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
  void queryClient.invalidateQueries({ queryKey: ['dlq'] });
  void queryClient.invalidateQueries({ queryKey: ['delivery', event.data.id] });
  void queryClient.invalidateQueries({ queryKey: ['overview'] });
}

/**
 * Mounted exactly once, from the authenticated app shell
 * (`components/Layout.tsx`) — the single owner of the one `EventStream`
 * connection for the whole app, so no page/component combination can
 * ever create a duplicate connection.
 */
export function useEventStream(queryClient: QueryClient): ConnectionStatus {
  const [status, setStatus] = useState<ConnectionStatus>('offline');
  const streamRef = useRef<EventStream | null>(null);

  useEffect(() => {
    const stream = new EventStream(getApiKey);
    streamRef.current = stream;

    const unsubscribeStatus = stream.on('status', setStatus);
    const unsubscribeEvent = stream.on('event', (event) => {
      invalidateForDeliveryEvent(queryClient, event);
    });

    if (getApiKey()) stream.start();

    // Logging in/out in another tab (or this one) should start/stop the
    // one connection rather than requiring a page reload.
    const unsubscribeApiKey = subscribeApiKey((key) => {
      if (key) stream.start();
      else stream.stop();
    });

    return () => {
      unsubscribeStatus();
      unsubscribeEvent();
      unsubscribeApiKey();
      stream.stop();
      streamRef.current = null;
    };
  }, [queryClient]);

  return status;
}
