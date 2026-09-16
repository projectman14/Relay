/**
 * Best-effort, in-memory, single-process duplicate suppression for
 * `relay listen` (README "Duplicate semantics"). The WebSocket stream is
 * explicitly best-effort (docs/05-API.md "WebSocket"): a reconnect can
 * replay a delivery lifecycle the CLI has already acted on if the same
 * underlying event produces more than one matching notification in a
 * short window (e.g. this process reconnects and the server re-sends
 * state it already sent, or — depending on delivery/destination
 * configuration — more than one delivery exists for the same event).
 *
 * This is NOT exactly-once processing, and does not attempt to be:
 * - **Key**: the webhook `eventId` (not the delivery ID) — forwarding is
 *   about "did I already forward this webhook," not "did I already see
 *   this specific delivery attempt."
 * - **TTL / size**: an entry expires after `ttlMs` (default 5 minutes)
 *   OR is evicted once the map exceeds `maxSize` (default 1000,
 *   oldest-inserted first) — whichever comes first. This bounds memory
 *   for a long-running `relay listen` session without needing any
 *   external store.
 * - **Restart behavior**: entirely in-memory. A CLI restart forgets
 *   everything it had seen — a webhook forwarded just before a restart
 *   may be forwarded again after one. This is acceptable for a local
 *   development tool and is explicitly not a durability guarantee.
 * - **Why not Redis/Postgres**: this is a single local CLI process
 *   observing an already-durable server-side pipeline (ADR-012); adding
 *   external state here would duplicate Relay's own delivery tracking
 *   for a purely cosmetic convenience (avoiding a duplicate local
 *   `POST`), which is explicitly out of scope.
 */

export interface EventDeduperOptions {
  ttlMs?: number;
  maxSize?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_SIZE = 1000;

export class EventDeduper {
  readonly #ttlMs: number;
  readonly #maxSize: number;
  readonly #now: () => number;
  readonly #seenAt = new Map<string, number>();

  constructor(options: EventDeduperOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#maxSize = options.maxSize ?? DEFAULT_MAX_SIZE;
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    return this.#seenAt.size;
  }

  /** Returns `true` if this key was already seen within the TTL window
   * (and marks it seen again either way); `false` for a genuinely new
   * key (and records it as seen). */
  hasSeenAndMark(key: string): boolean {
    const now = this.#now();
    const seenAt = this.#seenAt.get(key);
    const isDuplicate = seenAt !== undefined && now - seenAt < this.#ttlMs;

    // Re-inserting moves the key to the end of Map's iteration order,
    // which the eviction below relies on to always drop the oldest
    // (rather than the least-recently-marked-duplicate) entry.
    this.#seenAt.delete(key);
    this.#seenAt.set(key, now);

    while (this.#seenAt.size > this.#maxSize) {
      const oldestKey = this.#seenAt.keys().next().value;
      if (oldestKey === undefined) break;
      this.#seenAt.delete(oldestKey);
    }

    return isDuplicate;
  }
}
