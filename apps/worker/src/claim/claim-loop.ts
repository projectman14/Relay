/**
 * The worker's main loop:
 *
 *   Redis candidate → PostgreSQL authoritative claim → hand off to execution
 *
 * A Redis candidate is never treated as ownership
 * (docs/04-DELIVERY-ENGINE.md "Authoritative claim") — every candidate ID
 * goes through `claimPendingDelivery`'s conditional PostgreSQL UPDATE,
 * and only a successful claim (a returned row) starts lease renewal and
 * execution. A candidate PostgreSQL rejects (stale — already terminal,
 * already claimed, not yet due, or gone) is silently discarded: it has
 * already been removed from Redis by the atomic claim script, and
 * reconciliation is what re-adds it if PostgreSQL still considers it
 * schedulable.
 *
 * Runs on a fixed interval with the same overlap-guard/backoff pattern as
 * `reconciliation-loop.ts` (never a tight polling loop; never two ticks
 * running concurrently; capped exponential backoff after consecutive
 * failures).
 */

import { claimPendingDelivery, renewDeliveryLease, type RelayDb } from '@relay/db';
import { claimReadyDeliveries, type Redis } from '@relay/redis';
import type { Logger } from 'pino';

import type { SchedulerMetrics } from '../metrics.js';
import { noopExecutionPlaceholder, type ExecuteClaimedDelivery } from './execution-placeholder.js';
import { LeaseRenewalLoop } from './lease-renewal-loop.js';

export interface ClaimLoopDependencies {
  db: RelayDb;
  redis: Redis;
}

export interface ClaimLoopOptions {
  workerId: string;
  intervalMs: number;
  batchSize: number;
  leaseDurationMs: number;
  renewalIntervalMs: number;
  maxBackoffMs?: number;
  execute?: ExecuteClaimedDelivery;
  /** Injectable for tests; defaults to the real `claimReadyDeliveries`. */
  claimCandidatesFn?: typeof claimReadyDeliveries;
  /** Injectable for tests; defaults to the real `claimPendingDelivery`. */
  claimDeliveryFn?: typeof claimPendingDelivery;
  /** Injectable for tests; defaults to the real `renewDeliveryLease`. Passed
   * through to every `LeaseRenewalLoop` this loop creates. */
  renewLeaseFn?: typeof renewDeliveryLease;
}

export class ClaimLoop {
  readonly #deps: ClaimLoopDependencies;
  readonly #logger: Logger;
  readonly #metrics: SchedulerMetrics;
  readonly #options: Required<ClaimLoopOptions>;
  readonly #activeLeases = new Map<string, LeaseRenewalLoop>();

  #timer: NodeJS.Timeout | null = null;
  #stopped = true;
  #tickInProgress = false;
  #consecutiveFailures = 0;

  constructor(
    deps: ClaimLoopDependencies,
    logger: Logger,
    metrics: SchedulerMetrics,
    options: ClaimLoopOptions,
  ) {
    this.#deps = deps;
    this.#logger = logger;
    this.#metrics = metrics;
    this.#options = {
      maxBackoffMs: 60_000,
      execute: noopExecutionPlaceholder,
      claimCandidatesFn: claimReadyDeliveries,
      claimDeliveryFn: claimPendingDelivery,
      renewLeaseFn: renewDeliveryLease,
      ...options,
    };
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#consecutiveFailures = 0;
    this.#scheduleNext(0);
  }

  /**
   * Stops claiming new candidates and stops every active lease's renewal
   * loop. Deliveries already claimed are left `in_flight` under their
   * current (unrenewed) lease — they are not force-released — so the
   * reaper recovers them naturally once those leases expire, rather than
   * this process guessing at an outcome it has no execution result for.
   */
  stop(): void {
    this.#stopped = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    for (const renewalLoop of this.#activeLeases.values()) {
      renewalLoop.stop();
    }
    this.#activeLeases.clear();
    this.#metrics.workerActiveLeases.set(0);
  }

  get isRunning(): boolean {
    return !this.#stopped;
  }

  get activeLeaseCount(): number {
    return this.#activeLeases.size;
  }

  #scheduleNext(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.#tick(), delayMs);
  }

  async #tick(): Promise<void> {
    if (this.#stopped) return;

    if (this.#tickInProgress) {
      this.#scheduleNext(this.#options.intervalMs);
      return;
    }

    this.#tickInProgress = true;
    let nextDelayMs = this.#options.intervalMs;
    const startedAt = Date.now();

    try {
      const candidateIds = await this.#options.claimCandidatesFn(
        this.#deps.redis,
        new Date(),
        this.#options.batchSize,
      );
      this.#metrics.schedulerClaimsTotal.inc(candidateIds.length);

      await Promise.all(candidateIds.map((id) => this.#processCandidate(id)));

      this.#consecutiveFailures = 0;
    } catch (error) {
      this.#consecutiveFailures++;
      this.#logger.error(
        { err: error, consecutiveFailures: this.#consecutiveFailures },
        'claim loop tick failed',
      );
      nextDelayMs = Math.min(
        this.#options.intervalMs * 2 ** this.#consecutiveFailures,
        this.#options.maxBackoffMs,
      );
    } finally {
      this.#metrics.workerLoopDurationSeconds
        .labels('claim')
        .observe((Date.now() - startedAt) / 1000);
      this.#tickInProgress = false;
      this.#scheduleNext(nextDelayMs);
    }
  }

  async #processCandidate(deliveryId: string): Promise<void> {
    let claimed;
    try {
      claimed = await this.#options.claimDeliveryFn(this.#deps.db, {
        deliveryId,
        workerId: this.#options.workerId,
        now: new Date(),
        leaseDurationMs: this.#options.leaseDurationMs,
      });
    } catch (error) {
      this.#metrics.workerClaimsTotal.labels('error').inc();
      this.#logger.error({ err: error, deliveryId }, 'authoritative claim attempt errored');
      return;
    }

    if (!claimed) {
      this.#metrics.workerClaimsTotal.labels('stale').inc();
      this.#logger.debug({ deliveryId }, 'stale Redis candidate discarded — not claimable');
      return;
    }

    this.#metrics.workerClaimsTotal.labels('claimed').inc();

    const renewalLoop = new LeaseRenewalLoop({ db: this.#deps.db }, this.#logger, this.#metrics, {
      deliveryId,
      workerId: this.#options.workerId,
      leaseDurationMs: this.#options.leaseDurationMs,
      renewalIntervalMs: this.#options.renewalIntervalMs,
      renewFn: this.#options.renewLeaseFn,
    });
    renewalLoop.start();
    this.#activeLeases.set(deliveryId, renewalLoop);
    this.#metrics.workerActiveLeases.set(this.#activeLeases.size);

    try {
      await this.#options.execute(deliveryId, { renew: () => renewalLoop.renewNow() });
    } catch (error) {
      this.#logger.error(
        { err: error, deliveryId },
        'claimed delivery execution placeholder threw',
      );
    } finally {
      renewalLoop.stop();
      this.#activeLeases.delete(deliveryId);
      this.#metrics.workerActiveLeases.set(this.#activeLeases.size);
    }
  }
}
