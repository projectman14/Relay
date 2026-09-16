/**
 * WebSocket client for `relay listen` — connects to Relay's existing
 * `GET /api/v1/events/stream` (ADR-012, docs/05-API.md "WebSocket") using
 * the exact same authentication mechanism as every other management
 * client: `Authorization: Bearer <key>` at the upgrade request. This is
 * the header path documented in ADR-012 — available to the CLI because,
 * unlike a browser, it can set arbitrary headers — so there is no
 * first-message auth dance and no query-parameter credential (never
 * introduced here either; see docs/06-SECURITY.md "WebSocket").
 *
 * This is a plain consumer of Relay's existing event stream — it never
 * opens a second endpoint, never authenticates any other way, and never
 * writes anything back to Relay over this connection.
 */

import { isValidDeliveryEvent, type DeliveryEvent } from '@relay/core';
import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import { WebSocket } from 'ws';

export interface RelayEventStreamOptions {
  wsUrl: URL;
  apiKey: string;
  logger: Logger;
  /** Base delay for exponential backoff. Default 500ms. */
  baseBackoffMs?: number;
  /** Upper bound on reconnect delay, regardless of how many consecutive
   * failures have occurred. Default 30s — long enough to stop hammering
   * a down server, short enough that a developer doesn't wait minutes
   * after Relay comes back. */
  maxBackoffMs?: number;
  /** How long a connection must stay open before it's considered
   * "stable" and the backoff attempt counter resets. Default 2s. See
   * the class doc comment — this is deliberately NOT reset on every
   * `open`, only after it holds. */
  stableConnectionMs?: number;
}

type ConnectionState = 'idle' | 'connecting' | 'open' | 'closed';

function rawDataToString(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export interface RelayEventStreamEvents {
  connected: [];
  disconnected: [{ code: number; reason: string }];
  reconnecting: [{ attempt: number; delayMs: number }];
  event: [DeliveryEvent];
  error: [Error];
}

/**
 * Reconnection: exponential backoff with full jitter
 * (`random(0, min(maxBackoffMs, base * 2^attempt))`), so many CLI
 * instances reconnecting after a shared Relay restart don't all retry in
 * lockstep. The attempt counter resets to zero only after a connection
 * has stayed open for `stableConnectionMs` — deliberately NOT the moment
 * it opens: a server that accepts a connection and then immediately
 * closes it again (flapping, at capacity, restarting mid-handshake)
 * would otherwise reset backoff to the base delay on every single
 * attempt, defeating the entire point of backing off and hammering that
 * server in a tight loop. A connection that opens and then holds for the
 * stability window is genuinely healthy; one that doesn't make it that
 * far is treated as another consecutive failure.
 *
 * Never more than one connection attempt in flight: `#state` gates
 * `#connect()`, and `stop()` is the only thing that can move the state
 * to a terminal `closed` that `#scheduleReconnect` checks before ever
 * arming another timer.
 */
export class RelayEventStream extends EventEmitter {
  readonly #wsUrl: URL;
  readonly #apiKey: string;
  readonly #logger: Logger;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #stableConnectionMs: number;

  #socket: WebSocket | null = null;
  #state: ConnectionState = 'idle';
  #reconnectAttempt = 0;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #stabilityTimer: NodeJS.Timeout | null = null;
  #stopped = false;

  constructor(options: RelayEventStreamOptions) {
    super();
    this.#wsUrl = options.wsUrl;
    this.#apiKey = options.apiKey;
    this.#logger = options.logger;
    this.#baseBackoffMs = options.baseBackoffMs ?? 500;
    this.#maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.#stableConnectionMs = options.stableConnectionMs ?? 2_000;
  }

  start(): void {
    if (this.#stopped) return; // stop() is terminal — start() never resurrects a stopped stream
    if (this.#state === 'connecting' || this.#state === 'open') return; // no duplicate connections
    this.#connect();
  }

  /** Graceful shutdown: cancels any pending reconnect timer and closes
   * the live socket (if any) with a normal close frame. Terminal — a
   * stopped stream never reconnects, even if `start()` is called again. */
  stop(): void {
    this.#stopped = true;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    if (this.#stabilityTimer) {
      clearTimeout(this.#stabilityTimer);
      this.#stabilityTimer = null;
    }
    this.#state = 'closed';
    if (this.#socket) {
      const socket = this.#socket;
      this.#socket = null;
      socket.removeAllListeners();
      try {
        socket.close(1000, 'client shutting down');
      } catch {
        socket.terminate();
      }
    }
  }

  #connect(): void {
    this.#state = 'connecting';
    const socket = new WebSocket(this.#wsUrl, {
      headers: { authorization: `Bearer ${this.#apiKey}` },
    });
    this.#socket = socket;

    socket.once('open', () => {
      if (this.#socket !== socket) return; // superseded by a later stop()/reconnect
      this.#state = 'open';
      this.#stabilityTimer = setTimeout(() => {
        this.#stabilityTimer = null;
        this.#reconnectAttempt = 0;
      }, this.#stableConnectionMs);
      this.#stabilityTimer.unref();
      this.emit('connected');
    });

    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(data));
      } catch (error) {
        this.#logger.debug({ err: error }, 'discarding malformed websocket message');
        return;
      }
      if (!isValidDeliveryEvent(parsed)) {
        this.#logger.debug({ received: parsed }, 'discarding malformed delivery event');
        return;
      }
      this.emit('event', parsed);
    });

    socket.once('error', (error) => {
      this.emit('error', error);
    });

    socket.once('close', (code, reasonBuf) => {
      if (this.#socket !== socket) return; // already superseded
      this.#socket = null;
      if (this.#stabilityTimer) {
        clearTimeout(this.#stabilityTimer);
        this.#stabilityTimer = null;
      }
      const wasOpen = this.#state === 'open';
      this.#state = 'closed';
      const reason = reasonBuf.toString('utf8');
      if (wasOpen) {
        this.emit('disconnected', { code, reason });
      } else {
        this.emit(
          'error',
          new Error(`connection failed (code ${code}): ${reason || 'no reason given'}`),
        );
      }
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect(): void {
    if (this.#stopped) return;

    const attempt = this.#reconnectAttempt++;
    const capped = Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** attempt);
    const delayMs = Math.floor(Math.random() * capped);

    this.emit('reconnecting', { attempt: attempt + 1, delayMs });
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#stopped) return;
      this.#connect();
    }, delayMs);
    this.#reconnectTimer.unref();
  }

  // Narrows EventEmitter's untyped `on`/`emit` to this stream's specific
  // event map, as methods rather than a merged interface declaration
  // (which `@typescript-eslint/no-unsafe-declaration-merging` flags).
  override on<K extends keyof RelayEventStreamEvents>(
    event: K,
    listener: (...args: RelayEventStreamEvents[K]) => void,
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override emit<K extends keyof RelayEventStreamEvents>(
    event: K,
    ...args: RelayEventStreamEvents[K]
  ): boolean {
    return super.emit(event, ...args);
  }
}
