/**
 * Redis Lua scripts for scheduling coordination. Kept in one place rather
 * than scattered inline across the package — every script here documents
 * its inputs, outputs, atomicity guarantee, and failure behavior.
 *
 * Loaded via ioredis's `defineCommand` (see `scheduler.ts`), which caches
 * the script server-side (EVALSHA) and transparently falls back to EVAL
 * on a cache miss (e.g. after a Redis restart) — no manual SHA bookkeeping
 * needed here.
 */

/**
 * `claimReadyDeliveries` — atomically identifies and removes up to `limit`
 * schedulable delivery IDs whose score (next_attempt_at) is `<= now`.
 *
 * KEYS[1] = the scheduled-deliveries sorted set (`relay:scheduled`)
 * ARGV[1] = now, in milliseconds since the Unix epoch (same units as
 *           scored entries — see `scheduler.ts`'s `toScore`)
 * ARGV[2] = limit (max candidates to claim in this call)
 *
 * Returns: array of delivery ID strings (possibly empty), in ascending
 * score order.
 *
 * Atomicity: Redis executes the whole script as a single operation, so
 * concurrent callers can never both receive the same delivery ID from
 * this ZSET — the ZRANGEBYSCORE selection and the ZREM removal happen as
 * one indivisible step.
 *
 * IMPORTANT — this is a *coordination* claim, not the authoritative
 * delivery claim (docs/04-DELIVERY-ENGINE.md "Authoritative claim"): a
 * delivery ID being returned here means only "this may be ready to
 * attempt." The caller (the future delivery worker) MUST still perform
 * the conditional PostgreSQL transition (`UPDATE deliveries SET
 * status = 'in_flight', ... WHERE id = :id AND status = 'pending' AND
 * next_attempt_at <= now() RETURNING ...`) before treating the delivery
 * as owned. If that PostgreSQL transition affects zero rows, the
 * candidate was stale (already handled, paused, etc.) and the worker
 * must simply drop it — not re-add it to Redis, not treat it as an error.
 *
 * Failure behavior: removed entries are not re-added by this script if a
 * later step fails — recovering a claimed-but-never-processed delivery
 * (e.g. the worker crashes immediately after claiming) is reconciliation's
 * job (docs/04-DELIVERY-ENGINE.md "Reconciliation"), which re-enqueues any
 * PostgreSQL-pending delivery absent from Redis. This script never
 * touches PostgreSQL and never fails partially — either the whole
 * ZRANGEBYSCORE+ZREM happens, or (on a Redis-level error) none of it does.
 */
export const CLAIM_READY_DELIVERIES_SCRIPT = `
local key = KEYS[1]
local now = ARGV[1]
local limit = ARGV[2]

local ids = redis.call('ZRANGEBYSCORE', key, '-inf', now, 'LIMIT', 0, limit)
if #ids > 0 then
  redis.call('ZREM', key, unpack(ids))
end
return ids
`;
