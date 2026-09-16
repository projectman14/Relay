/**
 * Signal-driven graceful shutdown, extracted from `index.ts` so it can be
 * tested without spawning a real process or sending real OS signals
 * (README "Process lifecycle"). Handles SIGINT/SIGTERM: closes the
 * WebSocket, aborts in-flight forwarding requests, clears timers (all via
 * `ListenHandle.shutdown`), then exits.
 *
 * Idempotent: a second signal while already shutting down is a no-op —
 * this is what keeps a repeated Ctrl+C from racing two concurrent
 * shutdown sequences.
 */

import type { Logger } from 'pino';

import type { ListenHandle } from './commands/listen.js';

export interface WireShutdownOptions {
  handle: ListenHandle;
  logger: Logger;
  /** Injectable for tests — defaults to `process.on`. */
  on?: (signal: string, listener: () => void) => void;
  /** Injectable for tests — defaults to `process.exit`. */
  exit?: (code: number) => void;
  signals?: readonly string[];
}

export function wireShutdown(options: WireShutdownOptions): (signal: string) => void {
  const on = options.on ?? ((signal, listener) => process.on(signal as NodeJS.Signals, listener));
  const exit = options.exit ?? process.exit.bind(process);
  const signals = options.signals ?? ['SIGINT', 'SIGTERM'];

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    options.logger.info({ signal }, 'Shutting down');
    options.handle
      .shutdown()
      .then(() => exit(0))
      .catch((error: unknown) => {
        options.logger.error({ err: error }, 'error during shutdown');
        exit(1);
      });
  };

  for (const signal of signals) {
    on(signal, () => shutdown(signal));
  }

  return shutdown;
}
