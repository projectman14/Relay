/**
 * Deterministic unit tests for `WsConnectionRegistry` — heartbeat
 * timeout, backpressure-triggered disconnects, and connection limits.
 * Uses fake timers and fake `ws`-shaped sockets rather than real
 * WebSocket connections/real time, since these are timing-sensitive
 * properties this file wants to assert precisely and quickly rather than
 * relying on real wall-clock waits (real end-to-end WebSocket behavior —
 * auth, project isolation, multi-instance propagation — is covered by
 * `route.integration.test.ts` against real infrastructure).
 */

import { EventEmitter } from 'node:events';
import { Registry } from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWebSocketMetrics, type WebSocketMetrics } from './metrics.js';
import { WsConnectionRegistry } from './connection-registry.js';

class FakeSocket extends EventEmitter {
  bufferedAmount = 0;
  sent: string[] = [];
  terminated = false;
  closed: { code: number; reason: string } | null = null;
  sendShouldThrow = false;

  send(payload: string): void {
    if (this.sendShouldThrow) throw new Error('send failed');
    this.sent.push(payload);
  }
  ping(): void {
    // Test drives 'pong' emission explicitly — a real client responds
    // automatically; a "dead" fake simply never emits it.
  }
  terminate(): void {
    this.terminated = true;
  }
  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }
}

function silentLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
}

let metrics: WebSocketMetrics;

beforeEach(() => {
  metrics = createWebSocketMetrics(new Registry());
});

function makeRegistry(
  overrides: {
    maxTotalConnections?: number;
    maxConnectionsPerProject?: number;
    heartbeatIntervalMs?: number;
    maxBufferedBytes?: number;
  } = {},
) {
  return new WsConnectionRegistry(
    silentLogger(),
    metrics,
    {
      maxTotalConnections: overrides.maxTotalConnections ?? 100,
      maxConnectionsPerProject: overrides.maxConnectionsPerProject ?? 100,
    },
    { intervalMs: overrides.heartbeatIntervalMs ?? 30_000 },
    { maxBufferedBytes: overrides.maxBufferedBytes ?? 1_000_000 },
  );
}

describe('WsConnectionRegistry — connection tracking', () => {
  it('add/remove updates totalConnections and per-project counts', () => {
    const registry = makeRegistry();
    const socket = new FakeSocket();
    const id = registry.add('proj_a', socket as never);

    expect(registry.totalConnections).toBe(1);
    expect(registry.connectionsForProject('proj_a')).toBe(1);

    registry.remove(id, 'client_close');
    expect(registry.totalConnections).toBe(0);
    expect(registry.connectionsForProject('proj_a')).toBe(0);
  });

  it('24. removing a connection is idempotent and safe for an unknown id', () => {
    const registry = makeRegistry();
    expect(() => registry.remove('nonexistent', 'client_close')).not.toThrow();
  });

  it('27. checkLimits enforces the total connection limit', () => {
    const registry = makeRegistry({ maxTotalConnections: 1 });
    registry.add('proj_a', new FakeSocket() as never);

    const check = registry.checkLimits('proj_b');
    expect(check).toEqual({ allowed: false, reason: 'connection_limit_total' });
  });

  it('27. checkLimits enforces the per-project connection limit independently of other projects', () => {
    const registry = makeRegistry({ maxConnectionsPerProject: 1, maxTotalConnections: 100 });
    registry.add('proj_a', new FakeSocket() as never);

    expect(registry.checkLimits('proj_a')).toEqual({
      allowed: false,
      reason: 'connection_limit_project',
    });
    // A different project is completely unaffected by proj_a's limit.
    expect(registry.checkLimits('proj_b')).toEqual({ allowed: true });
  });
});

describe('WsConnectionRegistry — heartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('25 & 26. terminates a connection that never pongs, on the second heartbeat tick', () => {
    const registry = makeRegistry({ heartbeatIntervalMs: 1000 });
    const deadSocket = new FakeSocket();
    registry.add('proj_a', deadSocket as never);
    registry.startHeartbeat();

    vi.advanceTimersByTime(1000); // first ping sent, isAlive set false
    expect(deadSocket.terminated).toBe(false);
    expect(registry.totalConnections).toBe(1);

    vi.advanceTimersByTime(1000); // no pong arrived — terminated now
    expect(deadSocket.terminated).toBe(true);
    expect(registry.totalConnections).toBe(0);

    registry.stopHeartbeat();
  });

  it('a connection that pongs between pings survives indefinitely', () => {
    const registry = makeRegistry({ heartbeatIntervalMs: 1000 });
    const liveSocket = new FakeSocket();
    registry.add('proj_a', liveSocket as never);
    registry.startHeartbeat();

    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(1000);
      liveSocket.emit('pong');
    }

    expect(liveSocket.terminated).toBe(false);
    expect(registry.totalConnections).toBe(1);

    registry.stopHeartbeat();
  });

  it('stopHeartbeat prevents further ticks from running', () => {
    const registry = makeRegistry({ heartbeatIntervalMs: 1000 });
    const socket = new FakeSocket();
    registry.add('proj_a', socket as never);
    registry.startHeartbeat();
    registry.stopHeartbeat();

    vi.advanceTimersByTime(10_000);
    expect(socket.terminated).toBe(false);
    expect(registry.totalConnections).toBe(1);
  });
});

describe('WsConnectionRegistry — broadcast and backpressure', () => {
  it('sends the payload to every connection registered for the project', () => {
    const registry = makeRegistry();
    const a = new FakeSocket();
    const b = new FakeSocket();
    registry.add('proj_a', a as never);
    registry.add('proj_a', b as never);

    registry.broadcastToProject('proj_a', 'payload');

    expect(a.sent).toEqual(['payload']);
    expect(b.sent).toEqual(['payload']);
  });

  it('7 & 8. never sends to a connection registered under a different project', () => {
    const registry = makeRegistry();
    const a = new FakeSocket();
    const b = new FakeSocket();
    registry.add('proj_a', a as never);
    registry.add('proj_b', b as never);

    registry.broadcastToProject('proj_a', 'payload');

    expect(a.sent).toEqual(['payload']);
    expect(b.sent).toEqual([]);
  });

  it('29 & 30. a slow consumer over the buffered-bytes limit is dropped and disconnected, others unaffected', () => {
    const registry = makeRegistry({ maxBufferedBytes: 10 });
    const slow = new FakeSocket();
    slow.bufferedAmount = 999;
    const fast = new FakeSocket();
    registry.add('proj_a', slow as never);
    registry.add('proj_a', fast as never);

    registry.broadcastToProject('proj_a', 'payload');

    expect(slow.sent).toEqual([]);
    expect(slow.terminated).toBe(true);
    expect(fast.sent).toEqual(['payload']); // unaffected by the slow connection
    expect(registry.totalConnections).toBe(1); // only the slow one was removed
  });

  it('31. broadcasting after dropping a slow consumer still works for a subsequent call (subscriber loop stays responsive)', () => {
    const registry = makeRegistry({ maxBufferedBytes: 10 });
    const slow = new FakeSocket();
    slow.bufferedAmount = 999;
    registry.add('proj_a', slow as never);

    registry.broadcastToProject('proj_a', 'first'); // drops+removes `slow`

    const next = new FakeSocket();
    registry.add('proj_b', next as never);
    registry.broadcastToProject('proj_b', 'second');

    expect(next.sent).toEqual(['second']);
  });

  it('a send() that throws is caught, logged, and does not stop the fan-out to other connections', () => {
    const registry = makeRegistry();
    const broken = new FakeSocket();
    broken.sendShouldThrow = true;
    const ok = new FakeSocket();
    registry.add('proj_a', broken as never);
    registry.add('proj_a', ok as never);

    expect(() => registry.broadcastToProject('proj_a', 'payload')).not.toThrow();
    expect(ok.sent).toEqual(['payload']);
    // A throwing send is not itself a disconnect — only backpressure is.
    expect(registry.totalConnections).toBe(2);
  });

  it('broadcasting to a project with no connections is a no-op', () => {
    const registry = makeRegistry();
    expect(() => registry.broadcastToProject('nobody-here', 'payload')).not.toThrow();
  });
});

describe('WsConnectionRegistry — graceful shutdown', () => {
  it('closeAll closes every tracked connection and clears the registry', () => {
    const registry = makeRegistry();
    const a = new FakeSocket();
    const b = new FakeSocket();
    registry.add('proj_a', a as never);
    registry.add('proj_b', b as never);

    registry.closeAll();

    expect(a.closed).toEqual({ code: 1001, reason: 'server shutting down' });
    expect(b.closed).toEqual({ code: 1001, reason: 'server shutting down' });
    expect(registry.totalConnections).toBe(0);
  });
});
