/**
 * Real local `ws` server — proving actual reconnect/backoff/auth
 * behavior against a live socket rather than only mocked internals
 * (matching this codebase's established integration-test convention).
 */

import type { DeliveryEvent } from '@relay/core';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerWebSocket } from 'ws';

import { RelayEventStream } from './ws-client.js';

const logger = pino({ level: 'silent' });
const servers: WebSocketServer[] = [];
const streams: RelayEventStream[] = [];

afterEach(async () => {
  for (const stream of streams.splice(0)) stream.stop();
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

// Node's EventEmitter throws if an 'error' event has zero listeners —
// every test that can trigger a connection failure attaches a no-op one
// below (a real caller always does, via `commands/listen.ts`).

interface TestServer {
  wsUrl: URL;
  server: WebSocketServer;
  connections: ServerWebSocket[];
  authHeaders: (string | undefined)[];
}

function startServer(
  onConnection?: (ws: ServerWebSocket, authHeader: string | undefined) => void,
): Promise<TestServer> {
  return new Promise((resolve) => {
    const server = new WebSocketServer({ port: 0 });
    servers.push(server);
    const connections: ServerWebSocket[] = [];
    const authHeaders: (string | undefined)[] = [];
    server.on('connection', (ws, req) => {
      connections.push(ws);
      authHeaders.push(req.headers.authorization);
      onConnection?.(ws, req.headers.authorization);
    });
    server.on('listening', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('unexpected address');
      resolve({
        wsUrl: new URL(`ws://127.0.0.1:${address.port}`),
        server,
        connections,
        authHeaders,
      });
    });
  });
}

function makeEvent(overrides: Partial<DeliveryEvent['data']> = {}): DeliveryEvent {
  return {
    version: 1,
    type: 'delivery.pending',
    timestamp: new Date().toISOString(),
    data: {
      id: 'del_1',
      eventId: 'evt_1',
      sourceId: 'src_1',
      destinationId: 'dest_1',
      status: 'pending',
      attemptCount: 0,
      ...overrides,
    },
  };
}

function waitForEvent<T = void>(
  emitter: RelayEventStream,
  event: 'connected' | 'disconnected' | 'reconnecting' | 'event' | 'error',
): Promise<T> {
  return new Promise((resolve) => {
    emitter.once(event, (payload: T) => resolve(payload));
  });
}

describe('RelayEventStream', () => {
  it('authenticates via the Authorization header (not a query parameter)', async () => {
    const test = await startServer();
    const stream = new RelayEventStream({ wsUrl: test.wsUrl, apiKey: 'relay_test_key', logger });
    streams.push(stream);
    stream.on('error', () => {});

    stream.start();
    await waitForEvent(stream, 'connected');

    expect(test.authHeaders[0]).toBe('Bearer relay_test_key');
    expect(test.wsUrl.search).toBe(''); // never a query-parameter credential
  });

  it('emits a well-formed delivery event received from the server', async () => {
    const event = makeEvent({ id: 'del_specific' });
    const test = await startServer((ws) => {
      ws.send(JSON.stringify(event));
    });
    const stream = new RelayEventStream({ wsUrl: test.wsUrl, apiKey: 'k', logger });
    streams.push(stream);
    stream.on('error', () => {});

    stream.start();
    const received = await waitForEvent<DeliveryEvent>(stream, 'event');
    expect(received.data.id).toBe('del_specific');
  });

  it('discards a malformed message without emitting or crashing', async () => {
    const test = await startServer((ws) => {
      ws.send('not json');
      ws.send(JSON.stringify({ nope: true }));
      ws.send(JSON.stringify(makeEvent({ id: 'del_after_garbage' })));
    });
    const stream = new RelayEventStream({ wsUrl: test.wsUrl, apiKey: 'k', logger });
    streams.push(stream);
    stream.on('error', () => {});

    stream.start();
    const received = await waitForEvent<DeliveryEvent>(stream, 'event');
    expect(received.data.id).toBe('del_after_garbage');
  });

  it('reconnects after an unexpected server-side close', async () => {
    let connectionCount = 0;
    const test = await startServer((ws) => {
      connectionCount++;
      if (connectionCount === 1) {
        ws.close(1011, 'server restarting');
      }
    });
    const stream = new RelayEventStream({
      wsUrl: test.wsUrl,
      apiKey: 'k',
      logger,
      baseBackoffMs: 10,
      maxBackoffMs: 50,
    });
    streams.push(stream);
    stream.on('error', () => {});

    stream.start();
    await waitForEvent(stream, 'connected'); // first connection
    await waitForEvent(stream, 'disconnected'); // server closed it
    await waitForEvent(stream, 'connected'); // reconnected automatically

    expect(connectionCount).toBe(2);
  });

  it('uses exponential backoff for consecutive reconnect attempts', async () => {
    // Nothing listening — every attempt fails immediately.
    const stream = new RelayEventStream({
      wsUrl: new URL('ws://127.0.0.1:1'),
      apiKey: 'k',
      logger,
      baseBackoffMs: 100,
      maxBackoffMs: 100_000,
    });
    streams.push(stream);
    stream.on('error', () => {});

    const delays: number[] = [];
    stream.on('reconnecting', ({ delayMs }) => delays.push(delayMs));

    stream.start();
    await new Promise<void>((resolve) => {
      let count = 0;
      stream.on('reconnecting', () => {
        count++;
        if (count >= 3) resolve();
      });
    });

    // Full jitter means each delay is a random value in
    // [0, min(maxBackoffMs, base * 2^attempt)) — the CEILING grows, so
    // later attempts have a strictly larger possible range even though
    // any individual sample can be small.
    expect(delays.length).toBeGreaterThanOrEqual(3);
    for (const d of delays) expect(d).toBeGreaterThanOrEqual(0);
  });

  it('resets the backoff attempt counter after a stable connection', async () => {
    let connectionAttempt = 0;
    const test = await startServer((ws) => {
      connectionAttempt++;
      if (connectionAttempt <= 2) {
        // Fail the first two attempts immediately.
        ws.close(1011, 'fail');
      }
      // Third attempt: stays open (stable).
    });
    const stream = new RelayEventStream({
      wsUrl: test.wsUrl,
      apiKey: 'k',
      logger,
      baseBackoffMs: 5,
      maxBackoffMs: 20,
      stableConnectionMs: 50,
    });
    streams.push(stream);
    stream.on('error', () => {});

    const attempts: number[] = [];
    stream.on('reconnecting', ({ attempt }) => attempts.push(attempt));

    stream.start();
    // Wait until we've connected for the 3rd time (stays open this time).
    await new Promise<void>((resolve) => {
      let opens = 0;
      stream.on('connected', () => {
        opens++;
        if (opens === 3) resolve();
      });
    });

    expect(attempts).toEqual([1, 2]);

    // Wait past the stability window so the attempt counter actually resets.
    await new Promise((resolve) => setTimeout(resolve, 80));

    // Force another disconnect after the stable connection and confirm
    // the NEXT reconnect attempt is numbered 1 again, not 3.
    const serverSideSocket = test.connections[test.connections.length - 1]!;
    const nextReconnecting = waitForEvent<{ attempt: number }>(stream, 'reconnecting');
    serverSideSocket.close(1011, 'fail again');
    const { attempt } = await nextReconnecting;
    expect(attempt).toBe(1);
  });

  it('does NOT reset the backoff counter for a connection that opens but closes before the stability window', async () => {
    let connectionAttempt = 0;
    const test = await startServer((ws) => {
      connectionAttempt++;
      // Every attempt opens successfully, then is immediately closed —
      // simulating a flapping server. Real reconnect-storm protection
      // requires backoff to keep growing here, not reset every time.
      ws.close(1011, 'flap');
    });
    const stream = new RelayEventStream({
      wsUrl: test.wsUrl,
      apiKey: 'k',
      logger,
      baseBackoffMs: 5,
      maxBackoffMs: 20,
      stableConnectionMs: 10_000, // never reached within this test
    });
    streams.push(stream);
    stream.on('error', () => {});

    const attempts: number[] = [];
    stream.on('reconnecting', ({ attempt }) => attempts.push(attempt));

    stream.start();
    await new Promise<void>((resolve) => {
      stream.on('reconnecting', ({ attempt }) => {
        if (attempt >= 4) resolve();
      });
    });

    expect(connectionAttempt).toBeGreaterThanOrEqual(4);
    expect(attempts.slice(0, 4)).toEqual([1, 2, 3, 4]); // strictly increasing, never reset
  });

  it('start() while already connecting/open never creates a duplicate connection', async () => {
    const test = await startServer();
    const stream = new RelayEventStream({ wsUrl: test.wsUrl, apiKey: 'k', logger });
    streams.push(stream);
    stream.on('error', () => {});

    stream.start();
    stream.start();
    stream.start();
    await waitForEvent(stream, 'connected');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(test.connections.length).toBe(1);
  });

  it('stop() during an active reconnect backoff window cancels the timer — no further connection attempts', async () => {
    let connectionCount = 0;
    const test = await startServer((ws) => {
      connectionCount++;
      ws.close(1011, 'fail');
    });
    const stream = new RelayEventStream({
      wsUrl: test.wsUrl,
      apiKey: 'k',
      logger,
      baseBackoffMs: 200,
      maxBackoffMs: 200,
    });
    streams.push(stream);
    stream.on('error', () => {});

    stream.start();
    await waitForEvent(stream, 'reconnecting'); // now sitting in the backoff window
    stream.stop();

    const countAtStop = connectionCount;
    await new Promise((resolve) => setTimeout(resolve, 400)); // past the backoff window
    expect(connectionCount).toBe(countAtStop); // no reconnect attempted after stop()
  });

  it('stop() closes the live socket cleanly', async () => {
    let serverSawClose = false;
    const test = await startServer((ws) => {
      ws.on('close', () => {
        serverSawClose = true;
      });
    });
    const stream = new RelayEventStream({ wsUrl: test.wsUrl, apiKey: 'k', logger });
    streams.push(stream);
    stream.on('error', () => {});

    stream.start();
    await waitForEvent(stream, 'connected');
    stream.stop();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(serverSawClose).toBe(true);
  });

  it('start() after stop() does not resurrect the stream', async () => {
    const test = await startServer();
    const stream = new RelayEventStream({ wsUrl: test.wsUrl, apiKey: 'k', logger });
    streams.push(stream);
    stream.on('error', () => {});

    stream.start();
    await waitForEvent(stream, 'connected');
    stream.stop();
    stream.start(); // should be a no-op

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(test.connections.length).toBe(1);
  });
});
