import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';

import type { ListenHandle } from './commands/listen.js';
import { wireShutdown } from './shutdown.js';

const logger = pino({ level: 'silent' });

function fakeHandle(shutdown: () => Promise<void> = () => Promise.resolve()): ListenHandle {
  return {
    metrics: {
      connectionAttempts: 0,
      reconnects: 0,
      eventsReceived: 0,
      eventsFiltered: 0,
      eventsForwarded: 0,
      forwardingFailures: 0,
    },
    shutdown,
  };
}

describe('wireShutdown', () => {
  it('registers a listener for every signal and calls handle.shutdown on trigger', async () => {
    const listeners = new Map<string, () => void>();
    const on = vi.fn((signal: string, listener: () => void) => listeners.set(signal, listener));
    const exit = vi.fn();
    const shutdownFn = vi.fn().mockResolvedValue(undefined);

    wireShutdown({
      handle: fakeHandle(shutdownFn),
      logger,
      on,
      exit,
      signals: ['SIGINT', 'SIGTERM'],
    });

    expect(on).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    expect(on).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

    listeners.get('SIGINT')!();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(shutdownFn).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('is idempotent — a second signal while shutting down does not call shutdown again', async () => {
    const listeners = new Map<string, () => void>();
    const on = vi.fn((signal: string, listener: () => void) => listeners.set(signal, listener));
    const exit = vi.fn();
    let resolveShutdown!: () => void;
    const shutdownFn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveShutdown = resolve;
        }),
    );

    wireShutdown({ handle: fakeHandle(shutdownFn), logger, on, exit, signals: ['SIGINT'] });

    const sigint = listeners.get('SIGINT')!;
    sigint(); // first Ctrl+C
    sigint(); // impatient second Ctrl+C — must not start a second shutdown
    sigint();

    expect(shutdownFn).toHaveBeenCalledTimes(1);

    resolveShutdown();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('exits with code 1 if shutdown itself rejects', async () => {
    const listeners = new Map<string, () => void>();
    const on = vi.fn((signal: string, listener: () => void) => listeners.set(signal, listener));
    const exit = vi.fn();
    const shutdownFn = vi.fn().mockRejectedValue(new Error('boom'));

    wireShutdown({ handle: fakeHandle(shutdownFn), logger, on, exit, signals: ['SIGTERM'] });
    listeners.get('SIGTERM')!();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(exit).toHaveBeenCalledWith(1);
  });

  it('returns a directly callable shutdown trigger', async () => {
    const on = vi.fn();
    const exit = vi.fn();
    const shutdownFn = vi.fn().mockResolvedValue(undefined);

    const trigger = wireShutdown({ handle: fakeHandle(shutdownFn), logger, on, exit, signals: [] });
    trigger('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(shutdownFn).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
