/**
 * Browser WebSocket client for `GET /api/v1/events/stream` (ADR-012/013,
 * docs/05-API.md "WebSocket"). A native browser `WebSocket` cannot set
 * an `Authorization` header, so this always uses the existing
 * first-message auth fallback — the same protocol the CLI's header path
 * is an alternative to, never a new one: connect, then send
 * `{"type":"auth","token":"<key>"}` as the very first message. The raw
 * key is in the URL/query string at no point.
 *
 * Reconnection mirrors `packages/cli/src/ws-client.ts`'s design
 * (full-jitter exponential backoff, reset only after a connection holds
 * open past a stability window — never reset the instant it opens, or a
 * flapping server gets hammered at the base delay forever).
 *
 * Status is optimistic about the open->authenticated gap: the server
 * sends no explicit auth-ack frame, so `live` is reported the moment the
 * socket opens and the auth message is sent, not once a message is
 * actually received. If the credential is rejected, the server closes
 * the connection almost immediately (`4401`), which this reports as
 * `reconnecting` like any other drop — an operator sees a flicker to
 * `reconnecting`, never a UI stuck claiming `live` for a dead
 * connection.
 */

import type { DeliveryWsEvent } from '../api/types';

export type ConnectionStatus = 'offline' | 'reconnecting' | 'live';

type Listener<T extends unknown[]> = (...args: T) => void;

interface EventStreamEvents {
  status: [ConnectionStatus];
  event: [DeliveryWsEvent];
}

function isDeliveryWsEvent(value: unknown): value is DeliveryWsEvent {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || typeof v.type !== 'string' || typeof v.timestamp !== 'string') {
    return false;
  }
  const data = v.data;
  if (typeof data !== 'object' || data === null) return false;
  const d = data as Record<string, unknown>;
  return (
    typeof d.id === 'string' &&
    typeof d.eventId === 'string' &&
    typeof d.sourceId === 'string' &&
    typeof d.destinationId === 'string' &&
    typeof d.status === 'string' &&
    typeof d.attemptCount === 'number'
  );
}

export class EventStream {
  #socket: WebSocket | null = null;
  #state: 'idle' | 'connecting' | 'open' | 'closed' = 'idle';
  #stopped = false;
  #reconnectAttempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #stabilityTimer: ReturnType<typeof setTimeout> | null = null;
  #listeners: { [K in keyof EventStreamEvents]: Set<Listener<EventStreamEvents[K]>> } = {
    status: new Set(),
    event: new Set(),
  };

  readonly #getApiKey: () => string | null;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #stableConnectionMs: number;

  constructor(
    getApiKey: () => string | null,
    options: { baseBackoffMs?: number; maxBackoffMs?: number; stableConnectionMs?: number } = {},
  ) {
    this.#getApiKey = getApiKey;
    this.#baseBackoffMs = options.baseBackoffMs ?? 1000;
    this.#maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.#stableConnectionMs = options.stableConnectionMs ?? 3000;
  }

  on<K extends keyof EventStreamEvents>(
    event: K,
    listener: Listener<EventStreamEvents[K]>,
  ): () => void {
    this.#listeners[event].add(listener);
    return () => this.#listeners[event].delete(listener);
  }

  #emit<K extends keyof EventStreamEvents>(event: K, ...args: EventStreamEvents[K]): void {
    for (const listener of this.#listeners[event]) listener(...args);
  }

  start(): void {
    if (this.#stopped) return;
    if (this.#state === 'connecting' || this.#state === 'open') return; // no duplicate connections
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    if (this.#stabilityTimer) clearTimeout(this.#stabilityTimer);
    this.#reconnectTimer = null;
    this.#stabilityTimer = null;
    this.#state = 'closed';
    if (this.#socket) {
      const socket = this.#socket;
      this.#socket = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close(1000, 'client shutting down');
    }
    this.#emit('status', 'offline');
  }

  #connect(): void {
    const apiKey = this.#getApiKey();
    if (!apiKey) {
      this.#emit('status', 'offline');
      return;
    }

    this.#state = 'connecting';
    this.#emit('status', 'reconnecting');

    const url = new URL('/api/v1/events/stream', window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    this.#socket = socket;

    socket.onopen = () => {
      if (this.#socket !== socket) return;
      // Never a query parameter — the first message only
      // (docs/06-SECURITY.md "WebSocket").
      socket.send(JSON.stringify({ type: 'auth', token: apiKey }));

      this.#state = 'open';
      this.#stabilityTimer = setTimeout(() => {
        this.#stabilityTimer = null;
        this.#reconnectAttempt = 0;
      }, this.#stableConnectionMs);
      this.#emit('status', 'live');
    };

    socket.onmessage = (messageEvent: MessageEvent<string>) => {
      if (this.#socket !== socket) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(messageEvent.data);
      } catch {
        return;
      }
      if (isDeliveryWsEvent(parsed)) this.#emit('event', parsed);
    };

    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      if (this.#stabilityTimer) {
        clearTimeout(this.#stabilityTimer);
        this.#stabilityTimer = null;
      }
      this.#state = 'closed';
      this.#scheduleReconnect();
    };

    socket.onerror = () => {
      // 'close' always follows 'error' for a WebSocket — reconnect logic
      // lives there so it runs exactly once per failed attempt.
    };
  }

  #scheduleReconnect(): void {
    if (this.#stopped) return;
    this.#emit('status', 'reconnecting');

    const attempt = this.#reconnectAttempt++;
    const capped = Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** attempt);
    const delayMs = Math.floor(Math.random() * capped);

    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#stopped) return;
      this.#connect();
    }, delayMs);
  }
}
