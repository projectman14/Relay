import type { RelayDbHandle } from '@relay/db';
import type { Redis } from '@relay/redis';
import type { Logger } from 'pino';

export interface WorkerDependencies {
  db: RelayDbHandle;
  redis: Redis;
  logger: Logger;
}

/**
 * Minimal worker lifecycle skeleton. Candidate claiming, leasing, delivery
 * execution, retry orchestration, and reconciliation are a follow-up
 * feature (see docs/04-DELIVERY-ENGINE.md). This currently establishes
 * only start/stop semantics so the process can run and shut down cleanly.
 */
export class Worker {
  #running = false;
  readonly #deps: WorkerDependencies;

  constructor(deps: WorkerDependencies) {
    this.#deps = deps;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#deps.logger.info('worker started (no delivery processing implemented yet)');
  }

  get isRunning(): boolean {
    return this.#running;
  }

  /**
   * Stops claiming new work and starting new HTTP executions. Any future
   * in-flight execution tracking should be drained here within a bounded
   * time budget before dependencies are closed by the caller. Synchronous
   * today; kept as a distinct lifecycle step because draining in-flight
   * work will require awaiting once delivery execution exists.
   */
  stop(): void {
    if (!this.#running) return;
    this.#running = false;
    this.#deps.logger.info('worker stopped claiming new work');
  }
}
