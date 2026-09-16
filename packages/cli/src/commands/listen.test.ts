import type { DeliveryEvent } from '@relay/core';
import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';

import type { ListenConfig } from '../config.js';
import { EventDeduper } from '../dedup.js';
import type { ForwardOutcome } from '../forwarder.js';
import type { RelayEventStream, RelayEventStreamEvents } from '../ws-client.js';
import { startListen } from './listen.js';

const logger = pino({ level: 'silent' });

function baseConfig(overrides: Partial<ListenConfig> = {}): ListenConfig {
  return {
    sourceId: 'src_target',
    forwardTo: new URL('http://localhost:3000/webhook'),
    apiKey: 'relay_test_key',
    relayUrl: new URL('http://localhost:8080'),
    wsUrl: new URL('ws://localhost:8080/api/v1/events/stream'),
    json: false,
    logLevel: 'silent',
    ...overrides,
  };
}

/** A fake `RelayEventStream` driven directly by the test — avoids a real
 * socket for this file, since `ws-client.test.ts` already covers the
 * real-socket behavior; this file is about the orchestration logic
 * (filtering, dedup, forwarding) that sits on top of it. */
class FakeStream extends EventEmitter {
  started = false;
  stopped = false;
  start(): void {
    this.started = true;
  }
  stop(): void {
    this.stopped = true;
  }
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

function makeEvent(
  type: DeliveryEvent['type'],
  overrides: Partial<DeliveryEvent['data']> = {},
): DeliveryEvent {
  return {
    version: 1,
    type,
    timestamp: new Date().toISOString(),
    data: {
      id: 'del_1',
      eventId: 'evt_1',
      sourceId: 'src_target',
      destinationId: 'dest_1',
      status: 'pending',
      attemptCount: 0,
      ...overrides,
    },
  };
}

function setup(configOverrides: Partial<ListenConfig> = {}) {
  const stream = new FakeStream();
  const fetchDetailFn = vi.fn().mockResolvedValue({
    method: 'POST',
    contentType: 'application/json',
    headers: {},
  });
  const fetchPayloadFn = vi.fn().mockResolvedValue({
    body: Buffer.from('{}'),
    contentType: 'application/json',
  });
  const forwardFn = vi.fn().mockResolvedValue({
    kind: 'success',
    status: 200,
    durationMs: 5,
  } satisfies ForwardOutcome);

  const handle = startListen(baseConfig(configOverrides), {
    logger,
    createStream: () => stream as unknown as RelayEventStream,
    fetchDetailFn,
    fetchPayloadFn,
    forwardFn,
  });

  return { stream, fetchDetailFn, fetchPayloadFn, forwardFn, handle };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('startListen — filtering', () => {
  it('forwards a delivery.pending event matching the requested source', async () => {
    const { stream, forwardFn, handle } = setup();
    stream.emit('event', makeEvent('delivery.pending'));
    await flush();

    expect(forwardFn).toHaveBeenCalledTimes(1);
    expect(handle.metrics.eventsForwarded).toBe(1);
    await handle.shutdown();
  });

  it('ignores an event for a different source', async () => {
    const { stream, forwardFn, handle } = setup();
    stream.emit('event', makeEvent('delivery.pending', { sourceId: 'src_other' }));
    await flush();

    expect(forwardFn).not.toHaveBeenCalled();
    expect(handle.metrics.eventsFiltered).toBe(1);
    expect(handle.metrics.eventsForwarded).toBe(0);
    await handle.shutdown();
  });

  it('does not forward a pure status-update event (e.g. delivery.succeeded)', async () => {
    const { stream, forwardFn, handle } = setup();
    stream.emit('event', makeEvent('delivery.succeeded', { status: 'succeeded' }));
    await flush();

    expect(forwardFn).not.toHaveBeenCalled();
    await handle.shutdown();
  });

  it('forwards a delivery.replayed event for the matching source', async () => {
    const { stream, forwardFn, handle } = setup();
    stream.emit('event', makeEvent('delivery.replayed', { replayedFrom: 'del_0' }));
    await flush();

    expect(forwardFn).toHaveBeenCalledTimes(1);
    await handle.shutdown();
  });

  it('counts every matching-source event as received, regardless of type', async () => {
    const { stream, handle } = setup();
    stream.emit('event', makeEvent('delivery.pending'));
    stream.emit('event', makeEvent('delivery.succeeded', { status: 'succeeded' }));
    await flush();

    expect(handle.metrics.eventsReceived).toBe(2);
    await handle.shutdown();
  });
});

describe('startListen — duplicate suppression', () => {
  it('does not forward the same eventId twice within the dedup window', async () => {
    const dedup = new EventDeduper();
    const stream = new FakeStream();
    const forwardFn = vi.fn().mockResolvedValue({ kind: 'success', status: 200, durationMs: 1 });
    const handle = startListen(baseConfig(), {
      logger,
      createStream: () => stream as unknown as RelayEventStream,
      fetchDetailFn: vi.fn().mockResolvedValue({ method: 'POST', contentType: null, headers: {} }),
      fetchPayloadFn: vi.fn().mockResolvedValue({ body: Buffer.from('{}'), contentType: null }),
      forwardFn,
      dedup,
    });

    stream.emit('event', makeEvent('delivery.pending', { id: 'del_a', eventId: 'evt_dup' }));
    await flush();
    stream.emit('event', makeEvent('delivery.pending', { id: 'del_b', eventId: 'evt_dup' }));
    await flush();

    expect(forwardFn).toHaveBeenCalledTimes(1);
    await handle.shutdown();
  });

  it('forwards two different eventIds independently', async () => {
    const { stream, forwardFn, handle } = setup();
    stream.emit('event', makeEvent('delivery.pending', { eventId: 'evt_a' }));
    stream.emit('event', makeEvent('delivery.pending', { eventId: 'evt_b' }));
    await flush();

    expect(forwardFn).toHaveBeenCalledTimes(2);
    await handle.shutdown();
  });
});

describe('startListen — forwarding orchestration', () => {
  it('fetches delivery detail and payload using the WS event delivery id', async () => {
    const { stream, fetchDetailFn, fetchPayloadFn, handle } = setup();
    stream.emit('event', makeEvent('delivery.pending', { id: 'del_specific' }));
    await flush();

    expect(fetchDetailFn).toHaveBeenCalledWith(expect.any(URL), 'relay_test_key', 'del_specific');
    expect(fetchPayloadFn).toHaveBeenCalledWith(expect.any(URL), 'relay_test_key', 'del_specific');
    await handle.shutdown();
  });

  it('increments forwardingFailures when the REST fetch fails, without calling forwardFn', async () => {
    const stream = new FakeStream();
    const forwardFn = vi.fn();
    const handle = startListen(baseConfig(), {
      logger,
      createStream: () => stream as unknown as RelayEventStream,
      fetchDetailFn: vi.fn().mockRejectedValue(new Error('404')),
      fetchPayloadFn: vi.fn().mockResolvedValue({ body: Buffer.from(''), contentType: null }),
      forwardFn,
    });

    stream.emit('event', makeEvent('delivery.pending'));
    await flush();

    expect(forwardFn).not.toHaveBeenCalled();
    expect(handle.metrics.forwardingFailures).toBe(1);
    await handle.shutdown();
  });

  it('increments forwardingFailures (not eventsForwarded) when forwardFn reports a non-success outcome', async () => {
    const stream = new FakeStream();
    const forwardFn = vi
      .fn()
      .mockResolvedValue({ kind: 'server_error', status: 502, durationMs: 3 });
    const handle = startListen(baseConfig(), {
      logger,
      createStream: () => stream as unknown as RelayEventStream,
      fetchDetailFn: vi.fn().mockResolvedValue({ method: 'POST', contentType: null, headers: {} }),
      fetchPayloadFn: vi.fn().mockResolvedValue({ body: Buffer.from(''), contentType: null }),
      forwardFn,
    });

    stream.emit('event', makeEvent('delivery.pending'));
    await flush();

    expect(handle.metrics.forwardingFailures).toBe(1);
    expect(handle.metrics.eventsForwarded).toBe(0);
    await handle.shutdown();
  });
});

describe('startListen — lifecycle', () => {
  it('starts the underlying stream immediately', () => {
    const { stream, handle } = setup();
    expect(stream.started).toBe(true);
    void handle.shutdown();
  });

  it('shutdown stops the stream', async () => {
    const { stream, handle } = setup();
    await handle.shutdown();
    expect(stream.stopped).toBe(true);
  });

  it('shutdown waits for in-flight forwards to settle', async () => {
    let resolveForward!: (value: ForwardOutcome) => void;
    const stream = new FakeStream();
    const forwardFn = vi.fn().mockReturnValue(
      new Promise<ForwardOutcome>((resolve) => {
        resolveForward = resolve;
      }),
    );
    const handle = startListen(baseConfig(), {
      logger,
      createStream: () => stream as unknown as RelayEventStream,
      fetchDetailFn: vi.fn().mockResolvedValue({ method: 'POST', contentType: null, headers: {} }),
      fetchPayloadFn: vi.fn().mockResolvedValue({ body: Buffer.from(''), contentType: null }),
      forwardFn,
    });

    stream.emit('event', makeEvent('delivery.pending'));
    await flush();

    let shutdownResolved = false;
    const shutdownPromise = handle.shutdown().then(() => {
      shutdownResolved = true;
    });
    await flush();
    expect(shutdownResolved).toBe(false); // still waiting on the in-flight forward

    resolveForward({ kind: 'success', status: 200, durationMs: 1 });
    await shutdownPromise;
    expect(shutdownResolved).toBe(true);
  });
});
