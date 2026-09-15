/**
 * Renews one claimed delivery's lease on a fixed interval, independent of
 * the main claim loop's own cadence (docs/04-DELIVERY-ENGINE.md "Lease
 * lifecycle": "may be renewed while a bounded request is executing").
 * One instance per actively-claimed delivery, owned by `ClaimLoop`.
 *
 * Renewal failure (`renewDeliveryLease` returns `false`) means this
 * worker no longer owns the lease — this loop stops immediately and marks
 * itself as having lost ownership; it never "wins back" a lease. A
 * transient PostgreSQL error is treated differently: it's retried at the
 * same interval rather than immediately surrendering ownership, since the
 * worker might still genuinely hold the lease — the next successful
 * renewal attempt (returning `false` or `true`) is what actually
 * determines the outcome once connectivity resumes.
 */

import { renewDeliveryLease, type RelayDb } from '@relay/db';
import type { Logger } from 'pino';

import type { SchedulerMetrics } from '../metrics.js';

export interface LeaseRenewalDependencies {
  db: RelayDb;
}

export interface LeaseRenewalOptions {
  deliveryId: string;
  workerId: string;
  leaseDurationMs: number;
  renewalIntervalMs: number;
  /** Injectable for tests; defaults to the real `renewDeliveryLease`. */
  renewFn?: typeof renewDeliveryLease;
}

export class LeaseRenewalLoop {
  readonly #deps: LeaseRenewalDependencies;
  readonly #logger: Logger;
  readonly #metrics: SchedulerMetrics;
  readonly #options: Required<LeaseRenewalOptions>;

  #timer: NodeJS.Timeout | null = null;
  #stopped = true;
  #ownsLease = true;

  constructor(
    deps: LeaseRenewalDependencies,
    logger: Logger,
    metrics: SchedulerMetrics,
    options: LeaseRenewalOptions,
  ) {
    this.#deps = deps;
    this.#logger = logger;
    this.#metrics = metrics;
    this.#options = { renewFn: renewDeliveryLease, ...options };
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#scheduleNext(this.#options.renewalIntervalMs);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** `false` once a renewal attempt has definitively failed. */
  get ownsLease(): boolean {
    return this.#ownsLease;
  }

  /** Renews immediately, outside the timer cadence — for callers (e.g. a
   * future execution layer) that want an explicit extension around slow
   * work. Same success/failure semantics as the timer-driven renewal. */
  async renewNow(): Promise<boolean> {
    return this.#renew();
  }

  #scheduleNext(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.#tick(), delayMs);
  }

  async #tick(): Promise<void> {
    if (this.#stopped) return;
    await this.#renew();
    if (this.#ownsLease) {
      this.#scheduleNext(this.#options.renewalIntervalMs);
    }
  }

  async #renew(): Promise<boolean> {
    const newLeaseExpiresAt = new Date(Date.now() + this.#options.leaseDurationMs);

    try {
      const renewed = await this.#options.renewFn(this.#deps.db, {
        deliveryId: this.#options.deliveryId,
        workerId: this.#options.workerId,
        newLeaseExpiresAt,
      });

      if (renewed) {
        this.#metrics.workerLeaseRenewalsTotal.labels('success').inc();
        return true;
      }

      this.#metrics.workerLeaseRenewalsTotal.labels('failure').inc();
      this.#metrics.leaseExpirationsTotal.inc();
      this.#ownsLease = false;
      this.stop();
      this.#logger.warn(
        { deliveryId: this.#options.deliveryId, workerId: this.#options.workerId },
        'lease renewal failed — no longer own this delivery',
      );
      return false;
    } catch (error) {
      this.#metrics.workerLeaseRenewalsTotal.labels('error').inc();
      this.#logger.error(
        { err: error, deliveryId: this.#options.deliveryId, workerId: this.#options.workerId },
        'lease renewal attempt errored — retrying, not surrendering ownership yet',
      );
      return true; // unknown, not definitively lost — keep the timer running
    }
  }
}
