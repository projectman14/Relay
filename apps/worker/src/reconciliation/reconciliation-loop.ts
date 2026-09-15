/**
 * Runs `reconcileOnce` on a fixed interval — the "controlled reconciliation
 * frequency" this architecture requires instead of a tight scan loop (see
 * `reconcile.ts`'s module doc). Guards against overlapping runs (a slow
 * run never causes a second one to start concurrently) and backs off
 * (capped exponential) after consecutive failures so a persistent
 * PostgreSQL/Redis outage doesn't turn into a retry storm against either.
 */

import type { Logger } from 'pino';

import { getOldestScheduledAt, getReadyCount } from '@relay/redis';

import type { SchedulerMetrics } from '../metrics.js';
import {
  reconcileOnce as defaultReconcileOnce,
  type ReconcileDependencies,
  type ReconcileResult,
} from './reconcile.js';

export interface ReconciliationLoopOptions {
  intervalMs: number;
  horizonMs: number;
  batchSize: number;
  maxBatchesPerRun: number;
  /** Upper bound for backoff after consecutive failures. */
  maxBackoffMs?: number;
  /** Injectable for tests; defaults to the real `reconcileOnce`. */
  reconcileFn?: typeof defaultReconcileOnce;
}

export class ReconciliationLoop {
  readonly #deps: ReconcileDependencies;
  readonly #logger: Logger;
  readonly #metrics: SchedulerMetrics;
  readonly #options: Required<ReconciliationLoopOptions>;
  readonly #reconcileFn: (
    deps: ReconcileDependencies,
    options: {
      now: Date;
      horizonMs: number;
      batchSize: number;
      maxBatchesPerRun: number;
    },
  ) => Promise<ReconcileResult>;

  #timer: NodeJS.Timeout | null = null;
  #stopped = true;
  #runInProgress = false;
  #consecutiveFailures = 0;

  constructor(
    deps: ReconcileDependencies,
    logger: Logger,
    metrics: SchedulerMetrics,
    options: ReconciliationLoopOptions,
  ) {
    this.#deps = deps;
    this.#logger = logger;
    this.#metrics = metrics;
    this.#options = { maxBackoffMs: 5 * 60_000, reconcileFn: defaultReconcileOnce, ...options };
    this.#reconcileFn = this.#options.reconcileFn;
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
      // The previous run is still in flight (slower than the interval) —
      // skip this tick rather than overlapping; try again next interval.
      this.#scheduleNext(this.#options.intervalMs);
      return;
    }

    this.#runInProgress = true;
    let nextDelayMs = this.#options.intervalMs;

    try {
      const result = await this.#reconcileFn(this.#deps, {
        now: new Date(),
        horizonMs: this.#options.horizonMs,
        batchSize: this.#options.batchSize,
        maxBatchesPerRun: this.#options.maxBatchesPerRun,
      });

      this.#consecutiveFailures = 0;
      this.#metrics.reconciliationRunsTotal.labels('success').inc();
      this.#metrics.reconciliationDurationSeconds
        .labels('success')
        .observe(result.durationMs / 1000);
      this.#metrics.reconciliationBatchSize.observe(result.syncedCount);
      this.#metrics.reconciliationSyncedTotal.inc(result.syncedCount);
      this.#metrics.reconciliationStaleRemovedTotal.inc(result.staleRemovedCount);

      this.#logger.info(
        {
          syncedCount: result.syncedCount,
          staleRemovedCount: result.staleRemovedCount,
          truncated: result.truncated,
          durationMs: result.durationMs,
        },
        'reconciliation run completed',
      );

      await this.#refreshSchedulerGauges();
    } catch (error) {
      this.#consecutiveFailures++;
      this.#metrics.reconciliationRunsTotal.labels('failure').inc();
      this.#logger.error(
        { err: error, consecutiveFailures: this.#consecutiveFailures },
        'reconciliation run failed',
      );

      const backoffMs = Math.min(
        this.#options.intervalMs * 2 ** this.#consecutiveFailures,
        this.#options.maxBackoffMs,
      );
      nextDelayMs = backoffMs;
    } finally {
      this.#runInProgress = false;
      this.#scheduleNext(nextDelayMs);
    }
  }

  async #refreshSchedulerGauges(): Promise<void> {
    try {
      const now = new Date();
      const [readyCount, oldestScheduledAt] = await Promise.all([
        getReadyCount(this.#deps.redis, now),
        getOldestScheduledAt(this.#deps.redis),
      ]);

      this.#metrics.readyDeliveries.set(readyCount);
      this.#metrics.schedulerLagSeconds.set(
        oldestScheduledAt ? Math.max(0, (now.getTime() - oldestScheduledAt.getTime()) / 1000) : 0,
      );
    } catch (error) {
      // Gauge refresh failure shouldn't fail the reconciliation run itself
      // — it already succeeded — but it is worth knowing about.
      this.#logger.warn({ err: error }, 'failed to refresh scheduler gauges');
    }
  }
}
