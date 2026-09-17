import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EventStream } from './eventStream';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  url: string;
  sent: string[] = [];
  closed = false;
  closeCode: number | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string | URL) {
    this.url = String(url);
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code?: number) {
    this.closed = true;
    this.closeCode = code;
    this.onclose?.();
  }

  // Test helpers, not part of the real WebSocket API.
  triggerOpen() {
    this.onopen?.();
  }
  triggerMessage(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
  triggerServerClose() {
    this.onclose?.();
  }
}

const deliveryEvent = {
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
};

describe('EventStream', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not connect without an API key', () => {
    const stream = new EventStream(() => null);
    stream.start();
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it('authenticates via a first-message payload, never a query parameter', () => {
    const stream = new EventStream(() => 'rk_test_secret');
    stream.start();
    const socket = MockWebSocket.instances[0]!;
    expect(socket.url).not.toContain('rk_test_secret');

    socket.triggerOpen();
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0]!)).toEqual({ type: 'auth', token: 'rk_test_secret' });
  });

  it('reports "live" optimistically once the socket opens', () => {
    const stream = new EventStream(() => 'rk_test');
    const statuses: string[] = [];
    stream.on('status', (s) => statuses.push(s));

    stream.start();
    MockWebSocket.instances[0]!.triggerOpen();

    expect(statuses).toContain('live');
  });

  it('emits a validated delivery event to listeners', () => {
    const stream = new EventStream(() => 'rk_test');
    const events: unknown[] = [];
    stream.on('event', (e) => events.push(e));

    stream.start();
    const socket = MockWebSocket.instances[0]!;
    socket.triggerOpen();
    socket.triggerMessage(deliveryEvent);

    expect(events).toEqual([deliveryEvent]);
  });

  it('ignores malformed messages instead of crashing', () => {
    const stream = new EventStream(() => 'rk_test');
    const events: unknown[] = [];
    stream.on('event', (e) => events.push(e));

    stream.start();
    const socket = MockWebSocket.instances[0]!;
    socket.triggerOpen();
    socket.triggerMessage({ not: 'a delivery event' });

    expect(events).toHaveLength(0);
  });

  it('reconnects with exponential backoff after a drop', () => {
    const stream = new EventStream(() => 'rk_test', { baseBackoffMs: 1000, maxBackoffMs: 30000 });
    const statuses: string[] = [];
    stream.on('status', (s) => statuses.push(s));

    stream.start();
    MockWebSocket.instances[0]!.triggerOpen();
    MockWebSocket.instances[0]!.triggerServerClose();

    expect(statuses.at(-1)).toBe('reconnecting');
    expect(MockWebSocket.instances).toHaveLength(1);

    vi.advanceTimersByTime(1000);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('never creates a duplicate connection when start() is called twice', () => {
    const stream = new EventStream(() => 'rk_test');
    stream.start();
    stream.start();
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('reports "offline" and closes cleanly on stop()', () => {
    const stream = new EventStream(() => 'rk_test');
    const statuses: string[] = [];
    stream.on('status', (s) => statuses.push(s));

    stream.start();
    const socket = MockWebSocket.instances[0]!;
    socket.triggerOpen();
    stream.stop();

    expect(socket.closed).toBe(true);
    expect(socket.closeCode).toBe(1000);
    expect(statuses.at(-1)).toBe('offline');
  });

  it('does not reconnect after an intentional stop()', () => {
    const stream = new EventStream(() => 'rk_test', { baseBackoffMs: 1000 });
    stream.start();
    stream.stop();
    vi.advanceTimersByTime(60_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('resets the backoff counter only after the connection stays open past the stability window', () => {
    // Pin jitter to its ceiling so the scheduled delay is exactly the
    // capped exponential value, making the assertions deterministic.
    vi.spyOn(Math, 'random').mockReturnValue(0.999999);

    const stream = new EventStream(() => 'rk_test', {
      baseBackoffMs: 1000,
      maxBackoffMs: 30000,
      stableConnectionMs: 3000,
    });
    stream.start();

    const delayForAttempt = (attempt: number, capMs = 30000) =>
      Math.floor(0.999999 * Math.min(capMs, 1000 * 2 ** attempt));

    // First connection drops immediately — never reaches stability, so
    // attempt=0 -> delay ~= base * 2^0 = 1000ms.
    MockWebSocket.instances[0]!.triggerOpen();
    MockWebSocket.instances[0]!.triggerServerClose();
    const firstDelay = delayForAttempt(0);
    vi.advanceTimersByTime(firstDelay - 1);
    expect(MockWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(2);

    // Second connection also drops immediately without holding open —
    // attempt=1 -> delay ~= base * 2^1 = 2000ms, not reset back to 1000ms.
    MockWebSocket.instances[1]!.triggerOpen();
    MockWebSocket.instances[1]!.triggerServerClose();
    const secondDelay = delayForAttempt(1);
    vi.advanceTimersByTime(secondDelay - 1);
    expect(MockWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(3);
  });

  it('does reset the backoff counter once a connection holds open past the stability window', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999999);

    const stream = new EventStream(() => 'rk_test', {
      baseBackoffMs: 1000,
      maxBackoffMs: 30000,
      stableConnectionMs: 3000,
    });
    stream.start();

    const delayForAttempt = (attempt: number, capMs = 30000) =>
      Math.floor(0.999999 * Math.min(capMs, 1000 * 2 ** attempt));

    MockWebSocket.instances[0]!.triggerOpen();
    MockWebSocket.instances[0]!.triggerServerClose();
    vi.advanceTimersByTime(delayForAttempt(0)); // attempt 0 -> reconnect #2

    // This time let it stay open past the stability window before it drops.
    MockWebSocket.instances[1]!.triggerOpen();
    vi.advanceTimersByTime(3000);
    MockWebSocket.instances[1]!.triggerServerClose();

    // Backoff should be back at the base delay (1000ms), not 2000ms.
    const resetDelay = delayForAttempt(0);
    vi.advanceTimersByTime(resetDelay - 1);
    expect(MockWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(3);
  });
});
