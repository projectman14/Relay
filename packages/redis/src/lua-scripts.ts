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

/**
 * `acquireDestinationConcurrencySlot` — atomically claims one of a
 * destination's `max_concurrency` execution slots, or reports the
 * destination is full. See `destination-concurrency.ts`.
 *
 * KEYS[1] = the destination's concurrency ZSET
 * ARGV[1] = now, ms since epoch
 * ARGV[2] = limit (destinations.max_concurrency)
 * ARGV[3] = token (this acquisition's unique member)
 * ARGV[4] = leaseMs (how long the slot is held before it's considered
 *           abandoned and eligible for pruning)
 *
 * Returns 1 (acquired) or 0 (rejected — at limit).
 *
 * Crash safety: every call first prunes members whose score (expiry) has
 * already passed — a worker that crashes while holding a slot leaks it
 * for at most `leaseMs`, never permanently; no separate reaper process is
 * needed since pruning happens inline on the next acquisition attempt for
 * that destination (which happens continuously under real load).
 */
export const CONCURRENCY_ACQUIRE_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local token = ARGV[3]
local leaseMs = tonumber(ARGV[4])

redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local count = redis.call('ZCARD', key)
if count < limit then
  redis.call('ZADD', key, now + leaseMs, token)
  redis.call('PEXPIRE', key, leaseMs + 1000)
  return 1
else
  return 0
end
`;

/**
 * `admitDestinationRateLimit` — a per-destination token-bucket limiter.
 * See `destination-rate-limiter.ts` for parameter semantics (rate,
 * capacity/burst).
 *
 * KEYS[1] = the destination's rate-limit HASH
 * ARGV[1] = now, ms since epoch
 * ARGV[2] = rate, tokens/sec
 * ARGV[3] = capacity (bucket size — the burst allowance)
 * ARGV[4] = housekeeping TTL, seconds, refreshed on every call so an
 *           actively-used bucket never expires mid-use
 *
 * Returns {allowed(0/1), retryAfterMs}. `retryAfterMs` is the exact
 * (ceil'd) wait until at least one token would be available, computed
 * from the actual deficit — not a fixed guess — so callers can schedule
 * precisely rather than polling.
 */
export const RATE_LIMIT_ADMIT_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local capacity = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])

if tokens == nil then
  tokens = capacity
  ts = now
end

local elapsedMs = now - ts
if elapsedMs > 0 then
  tokens = math.min(capacity, tokens + (elapsedMs / 1000.0) * rate)
  ts = now
end

if tokens >= 1 then
  tokens = tokens - 1
  redis.call('HMSET', key, 'tokens', tokens, 'ts', ts)
  redis.call('EXPIRE', key, ttl)
  return {1, 0}
else
  local deficit = 1 - tokens
  local waitMs = math.ceil((deficit / rate) * 1000)
  redis.call('HMSET', key, 'tokens', tokens, 'ts', ts)
  redis.call('EXPIRE', key, ttl)
  return {0, waitMs}
end
`;

/**
 * `admitDestinationCircuit` — atomic admission check + (where applicable)
 * OPEN -> HALF_OPEN transition + half-open probe acquisition, all in one
 * round trip so concurrent workers can never both believe they hold the
 * single half-open probe. See `destination-circuit.ts`.
 *
 * KEYS[1] = the destination's circuit HASH (`state`, `opened_at`, `failures`)
 * KEYS[2] = the destination's probe lock STRING
 * ARGV[1] = now, ms since epoch
 * ARGV[2] = cooldownMs (OPEN -> HALF_OPEN eligibility, mirrors
 *           `@relay/core`'s `CircuitBreakerPolicy.cooldownMs`)
 * ARGV[3] = probeLeaseMs (how long a granted probe lock is held before a
 *           crashed prober's lock is considered abandoned)
 * ARGV[4] = token (this call's unique candidate probe-holder token)
 *
 * Returns {allowed(0/1), state(string), probeToken(string, '' if this
 * call is not the probe holder), retryAfterMs}.
 *
 * A missing HASH (destination never failed) is treated as `closed` —
 * closed is the implicit default, matching `@relay/core`'s `CLOSED_CIRCUIT`.
 *
 * This mirrors, rather than calls, `@relay/core`'s pure
 * `evaluateCircuitCooldown`/state semantics: Lua cannot invoke the
 * TypeScript implementation, and the OPEN -> HALF_OPEN transition plus
 * probe-lock acquisition must be one atomic step across concurrent
 * workers, which a read-then-call-core-then-write pattern cannot provide
 * (see `destination-circuit.ts`'s module doc for why this is a
 * deliberate, documented exception rather than duplicated business logic
 * by accident).
 */
export const CIRCUIT_ADMISSION_SCRIPT = `
local circuitKey = KEYS[1]
local probeKey = KEYS[2]
local now = tonumber(ARGV[1])
local cooldownMs = tonumber(ARGV[2])
local probeLeaseMs = tonumber(ARGV[3])
local token = ARGV[4]

local state = redis.call('HGET', circuitKey, 'state')
if state == false then state = 'closed' end

if state == 'closed' then
  return {1, 'closed', '', 0}
end

if state == 'open' then
  local openedAtRaw = redis.call('HGET', circuitKey, 'opened_at')
  local openedAt = tonumber(openedAtRaw) or now
  local cooldownEnds = openedAt + cooldownMs
  if now < cooldownEnds then
    return {0, 'open', '', cooldownEnds - now}
  end

  redis.call('HSET', circuitKey, 'state', 'half_open')
  local got = redis.call('SET', probeKey, token, 'NX', 'PX', probeLeaseMs)
  if got then
    return {1, 'half_open', token, 0}
  else
    return {0, 'half_open', '', probeLeaseMs}
  end
end

-- state == 'half_open'
local got = redis.call('SET', probeKey, token, 'NX', 'PX', probeLeaseMs)
if got then
  return {1, 'half_open', token, 0}
end
local ttl = redis.call('PTTL', probeKey)
if not ttl or ttl < 0 then ttl = probeLeaseMs end
return {0, 'half_open', '', ttl}
`;

/**
 * `recordDestinationCircuitOutcome` — atomically applies the result of
 * one destination execution to the circuit's persisted state. Always
 * re-reads the live state rather than trusting a value computed earlier
 * (e.g. at admission time), so it self-corrects even if the caller's view
 * is stale. See `destination-circuit.ts`.
 *
 * KEYS[1] = circuit HASH, KEYS[2] = probe lock STRING
 * ARGV[1] = now, ARGV[2] = success (1/0), ARGV[3] = failureThreshold
 *           (mirrors `CircuitBreakerPolicy.failureThreshold`)
 * ARGV[4] = probeToken ('' if this execution was not the half-open
 *           probe — only the actual probe holder may close/reopen from
 *           half_open, and only that same token may release the lock)
 * ARGV[5] = housekeeping TTL, seconds
 *
 * Returns the resulting state string, plus a transition label ('' if the
 * state didn't change) for metrics — see `destination-circuit.ts`.
 *
 * Only a CLOSED failure count or a HALF_OPEN probe result can change
 * state; called for an OPEN destination is a caller bug (no execution
 * should occur while open — see `admitDestinationCircuit`) and is a
 * defensive no-op here rather than corrupting state.
 */
export const CIRCUIT_RECORD_OUTCOME_SCRIPT = `
local circuitKey = KEYS[1]
local probeKey = KEYS[2]
local now = tonumber(ARGV[1])
local success = tonumber(ARGV[2])
local threshold = tonumber(ARGV[3])
local probeToken = ARGV[4]
local ttl = tonumber(ARGV[5])

local function releaseProbeIfOwned()
  if probeToken ~= '' then
    local current = redis.call('GET', probeKey)
    if current == probeToken then
      redis.call('DEL', probeKey)
    end
  end
end

local state = redis.call('HGET', circuitKey, 'state')
if state == false then state = 'closed' end

if state == 'half_open' then
  if success == 1 then
    redis.call('HSET', circuitKey, 'state', 'closed', 'failures', 0)
    redis.call('EXPIRE', circuitKey, ttl)
    releaseProbeIfOwned()
    return {'closed', 'half_open_to_closed'}
  else
    redis.call('HSET', circuitKey, 'state', 'open', 'opened_at', now, 'failures', 0)
    redis.call('EXPIRE', circuitKey, ttl)
    releaseProbeIfOwned()
    return {'open', 'half_open_to_open'}
  end
end

if state == 'closed' then
  if success == 1 then
    redis.call('HSET', circuitKey, 'failures', 0)
    redis.call('EXPIRE', circuitKey, ttl)
    return {'closed', ''}
  else
    local failures = redis.call('HINCRBY', circuitKey, 'failures', 1)
    redis.call('EXPIRE', circuitKey, ttl)
    if failures >= threshold then
      redis.call('HSET', circuitKey, 'state', 'open', 'opened_at', now, 'failures', 0)
      return {'open', 'closed_to_open'}
    end
    return {'closed', ''}
  end
end

-- state == 'open': no execution should have occurred; defensive no-op.
return {state, ''}
`;

/**
 * `abortDestinationCircuitProbe` — releases a granted half-open probe
 * lock WITHOUT recording any success/failure outcome. Needed when
 * admission was granted the probe by `admitDestinationCircuit` but
 * execution was then aborted for an unrelated reason before any HTTP
 * request happened (rate-limited, or destination concurrency full) — no
 * execution occurred, so it must not count as either a successful or
 * failed probe, but the scarce probe lock must not sit held for its full
 * lease either (that would needlessly delay the next real probe
 * attempt). See `destination-admission.ts`.
 *
 * KEYS[1] = probe lock key, ARGV[1] = token
 * Returns 1 if released (this call owned the lock), 0 otherwise (already
 * released, expired, or owned by someone else — never forcibly clears
 * another holder's lock).
 */
export const ABORT_CIRCUIT_PROBE_SCRIPT = `
local probeKey = KEYS[1]
local token = ARGV[1]
local current = redis.call('GET', probeKey)
if current == token then
  redis.call('DEL', probeKey)
  return 1
end
return 0
`;
