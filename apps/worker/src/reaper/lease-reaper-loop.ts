/**
 * Runs `recoverExpiredLeases` on a fixed interval — never a tight
 * polling loop, and bounded per tick by `batchSize` (docs/04-DELIVERY-ENGINE.md
 * "Crash recovery"). Same overlap-guard/backoff pattern as
 * `reconciliation-loop.ts` and `claim-loop.ts`: a slow tick is never
 * joined by a second one, and consecutive failures back off
 * (capped exponential) instead of hammering PostgreSQL during an outage.
 *
 * Safe to run from multiple worker processes concurrently —
 * `recoverExpiredLeases` uses `FOR UPDATE SKIP LOCKED` internally (see
 * `packages/db/src/queries/leases.ts`), so concurrent reaper instances
 * never double-recover the same row.
 */

import type { RelayDb } from '@relay/db';
import { recoverExpiredLeases } from '@relay/db';
import type { Logger } from 'pino';

import type { SchedulerMetrics } from '../metrics.js';

export interface LeaseReaperDependencies {
  db: RelayDb;
}

export interface LeaseReaperLoopOptions {
  intervalMs: number;
  batchSize: number;
  maxBackoffMs?: number;
  /** Injectable for tests; defaults to the real `recoverExpiredLeases`. */
  recoverFn?: typeof recoverExpiredLeases;
}

export class LeaseReaperLoop {
  readonly #deps: LeaseReaperDependencies;
  readonly #logger: Logger;
  readonly #metrics: SchedulerMetrics;
  readonly #options: Required<LeaseReaperLoopOptions>;

  #timer: NodeJS.Timeout | null = null;
  #stopped = true;
  #runInProgress = false;
  #consecutiveFailures = 0;

  constructor(
    deps: LeaseReaperDependencies,
    logger: Logger,
    metrics: SchedulerMetrics,
    options: LeaseReaperLoopOptions,
  ) {
    this.#deps = deps;
    this.#logger = logger;
    this.#metrics = metrics;
    this.#options = { maxBackoffMs: 5 * 60_000, recoverFn: recoverExpiredLeases, ...options };
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#consecutiveFailures = 0;
    this.#scheduleNext(0);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  get isRunning(): boolean {
    return !this.#stopped;
  }

  #scheduleNext(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.#tick(), delayMs);
  }

  async #tick(): Promise<void> {
    if (this.#stopped) return;

    if (this.#runInProgress) {
      this.#scheduleNext(this.#options.intervalMs);
      return;
    }

    this.#runInProgress = true;
    let nextDelayMs = this.#options.intervalMs;
    const startedAt = Date.now();

    try {
      const recovered = await this.#options.recoverFn(this.#deps.db, {
        now: new Date(),
        limit: this.#options.batchSize,
      });

      this.#consecutiveFailures = 0;
      this.#metrics.leaseRecoveriesTotal.inc(recovered.length);

      if (recovered.length > 0) {
        this.#logger.info({ count: recovered.length }, 'reaper recovered expired leases');
      }
    } catch (error) {
      this.#consecutiveFailures++;
      this.#logger.error(
        { err: error, consecutiveFailures: this.#consecutiveFailures },
        'lease reaper tick failed',
      );
      nextDelayMs = Math.min(
        this.#options.intervalMs * 2 ** this.#consecutiveFailures,
        this.#options.maxBackoffMs,
      );
    } finally {
      this.#metrics.workerLoopDurationSeconds
        .labels('reaper')
        .observe((Date.now() - startedAt) / 1000);
      this.#runInProgress = false;
      this.#scheduleNext(nextDelayMs);
    }
  }
}
