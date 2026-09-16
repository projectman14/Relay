/**
 * In-process tracking of every authenticated WebSocket connection this API
 * instance currently holds (ADR-012). This is local, per-process state —
 * it is NOT the cross-instance fan-out mechanism (that's
 * `broadcaster.ts` + Redis pub/sub); it is what a single instance uses to
 * know which of its own sockets belong to which project, enforce
 * connection limits, run the heartbeat, and apply backpressure.
 *
 * Never a source of truth for anything: losing this map (process
 * restart) only means those connections' clients must reconnect — see
 * docs/05-API.md "WebSocket" "Best-effort semantics".
 */

import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { WebSocket } from 'ws';

import type { WebSocketMetrics } from './metrics.js';

export type WsDisconnectReason =
  | 'client_close'
  | 'heartbeat_timeout'
  | 'slow_consumer'
  | 'server_shutdown'
  | 'auth_timeout'
  | 'error';

export interface WsConnectionLimits {
  maxTotalConnections: number;
  maxConnectionsPerProject: number;
}

export interface WsHeartbeatConfig {
  /** How often the server pings every open connection. A connection that
   * hasn't ponged since the *previous* ping is terminated the next time
   * this interval fires — so the effective worst-case detection time for
   * a dead connection is close to 2x this interval, never unbounded. */
  intervalMs: number;
}

export interface WsBackpressureConfig {
  /** `socket.bufferedAmount` (bytes not yet flushed to the OS socket)
   * above which a connection is considered a slow consumer and is
   * dropped rather than allowed to accumulate unbounded queued data. */
  maxBufferedBytes: number;
}

interface TrackedConnection {
  id: string;
  socket: WebSocket;
  projectId: string;
  isAlive: boolean;
  connectedAt: Date;
}

export type ConnectionLimitCheck =
  | { allowed: true }
  | { allowed: false; reason: 'connection_limit_total' | 'connection_limit_project' };

export class WsConnectionRegistry {
  readonly #logger: Logger;
  readonly #metrics: WebSocketMetrics;
  readonly #limits: WsConnectionLimits;
  readonly #heartbeat: WsHeartbeatConfig;
  readonly #backpressure: WsBackpressureConfig;

  readonly #connections = new Map<string, TrackedConnection>();
  readonly #byProject = new Map<string, Set<string>>();
  #heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    logger: Logger,
    metrics: WebSocketMetrics,
    limits: WsConnectionLimits,
    heartbeat: WsHeartbeatConfig,
    backpressure: WsBackpressureConfig,
  ) {
    this.#logger = logger;
    this.#metrics = metrics;
    this.#limits = limits;
    this.#heartbeat = heartbeat;
    this.#backpressure = backpressure;
  }

  get totalConnections(): number {
    return this.#connections.size;
  }

  connectionsForProject(projectId: string): number {
    return this.#byProject.get(projectId)?.size ?? 0;
  }

  /** Checked before accepting a connection (and again, defensively, right
   * before registering it — see `route.ts`) so a burst of concurrent
   * upgrades for the same project can't all pass a stale count check. */
  checkLimits(projectId: string): ConnectionLimitCheck {
    if (this.#connections.size >= this.#limits.maxTotalConnections) {
      return { allowed: false, reason: 'connection_limit_total' };
    }
    if (this.connectionsForProject(projectId) >= this.#limits.maxConnectionsPerProject) {
      return { allowed: false, reason: 'connection_limit_project' };
    }
    return { allowed: true };
  }

  /** Registers an already-authenticated, already-upgraded socket. Callers
   * MUST have already checked `checkLimits` for this `projectId`. */
  add(projectId: string, socket: WebSocket): string {
    const id = randomUUID();
    const entry: TrackedConnection = {
      id,
      socket,
      projectId,
      isAlive: true,
      connectedAt: new Date(),
    };
    this.#connections.set(id, entry);
    let projectSet = this.#byProject.get(projectId);
    if (!projectSet) {
      projectSet = new Set();
      this.#byProject.set(projectId, projectSet);
    }
    projectSet.add(id);

    socket.on('pong', () => {
      entry.isAlive = true;
    });

    this.#metrics.connectionsTotal.inc();
    this.#metrics.activeConnections.set(this.#connections.size);
    return id;
  }

  remove(connectionId: string, reason: WsDisconnectReason): void {
    const entry = this.#connections.get(connectionId);
    if (!entry) return;

    this.#connections.delete(connectionId);
    const projectSet = this.#byProject.get(entry.projectId);
    if (projectSet) {
      projectSet.delete(connectionId);
      if (projectSet.size === 0) this.#byProject.delete(entry.projectId);
    }

    this.#metrics.activeConnections.set(this.#connections.size);
    this.#metrics.disconnectsTotal.labels(reason).inc();
    this.#logger.info(
      { connectionId, projectId: entry.projectId, reason },
      'websocket connection closed',
    );
  }

  /**
   * Fans out one event to every connection registered for `projectId`.
   * Never awaits a socket flush and never blocks on a slow consumer — a
   * full send buffer (`bufferedAmount` over the configured threshold)
   * drops the event and terminates that one connection; every other
   * connection in the loop is unaffected (same isolation principle as
   * per-destination delivery — one slow consumer never blocks another).
   */
  broadcastToProject(projectId: string, payload: string): void {
    const ids = this.#byProject.get(projectId);
    if (!ids || ids.size === 0) return;

    // Snapshot: `remove` mutates the same Set this loop iterates over.
    for (const id of [...ids]) {
      const entry = this.#connections.get(id);
      if (!entry) continue;

      if (entry.socket.bufferedAmount > this.#backpressure.maxBufferedBytes) {
        this.#metrics.eventsDroppedTotal.labels('slow_consumer').inc();
        this.#logger.warn(
          { connectionId: id, projectId, bufferedAmount: entry.socket.bufferedAmount },
          'websocket slow consumer exceeded buffered-bytes limit, disconnecting',
        );
        entry.socket.terminate();
        this.remove(id, 'slow_consumer');
        continue;
      }

      try {
        entry.socket.send(payload);
      } catch (error) {
        this.#metrics.eventsDroppedTotal.labels('send_error').inc();
        this.#logger.warn({ err: error, connectionId: id, projectId }, 'websocket send failed');
      }
    }
  }

  /** Classic `ws`-library heartbeat: ping everyone, terminate anyone who
   * didn't pong since the previous tick. See `WsHeartbeatConfig`'s doc
   * comment for the resulting worst-case detection bound. */
  startHeartbeat(): void {
    if (this.#heartbeatTimer) return;
    this.#heartbeatTimer = setInterval(() => {
      for (const [id, entry] of [...this.#connections]) {
        if (!entry.isAlive) {
          this.#logger.info(
            { connectionId: id, projectId: entry.projectId },
            'websocket heartbeat timeout',
          );
          entry.socket.terminate();
          this.remove(id, 'heartbeat_timeout');
          continue;
        }
        entry.isAlive = false;
        try {
          entry.socket.ping();
        } catch {
          // A ping failing this synchronously means the socket is
          // already dead; the next tick's isAlive check will clean it up.
        }
      }
    }, this.#heartbeat.intervalMs);
    this.#heartbeatTimer.unref();
  }

  stopHeartbeat(): void {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
  }

  /** Graceful shutdown: closes every tracked connection with a normal
   * close frame rather than abruptly dropping the TCP connection. */
  closeAll(): void {
    for (const [id, entry] of [...this.#connections]) {
      try {
        entry.socket.close(1001, 'server shutting down');
      } catch {
        entry.socket.terminate();
      }
      this.remove(id, 'server_shutdown');
    }
  }
}
