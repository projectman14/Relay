/**
 * Distributed circuit-breaker coordination — docs/04-DELIVERY-ENGINE.md
 * "Circuit breaker" (ADR-005, ADR-009). `packages/core`'s
 * `circuit-breaker.ts` implements the pure CLOSED/OPEN/HALF_OPEN
 * transition rules and is the single source of truth for *what* those
 * rules are; this module coordinates *applying* them across concurrently
 * racing workers hitting the same destination, which requires atomicity
 * `packages/core`'s pure, single-process functions cannot provide on
 * their own.
 *
 * Both Lua scripts here (`CIRCUIT_ADMISSION_SCRIPT`,
 * `CIRCUIT_RECORD_OUTCOME_SCRIPT`) are a deliberate, documented exception
 * to "don't duplicate business logic": they re-implement the same
 * transition rules `packages/core`'s pure functions encode
 * (`recordCircuitFailure`/`recordCircuitSuccess`/`evaluateCircuitCooldown`),
 * because Lua cannot call TypeScript and the OPEN -> HALF_OPEN transition
 * plus the single-probe-holder guarantee must be one atomic Redis
 * operation — a "read state, call packages/core, write state" sequence
 * from JS would race exactly the way `packages/db`'s conditional-UPDATE
 * lease operations were designed to avoid (see `packages/db/src/queries/leases.ts`'s
 * doc comment for the same reasoning applied to delivery leases). Keep
 * both in sync if the policy semantics ever change; ADR-009 documents
 * this trade-off.
 *
 * Circuit state here is Redis-coordinated only — it is deliberately NOT
 * the authoritative source of any delivery's own status (ADR-001 still
 * governs that). `destinations.circuit_state`/`circuit_opened_at`
 * (existing columns, previously unused) are best-effort mirrored here
 * purely for external inspection continuity; they are never read back for
 * admission decisions — see `apps/worker/src/execution/destination-admission.ts`.
 */

import type { Redis } from 'ioredis';

import { destinationCircuitKey, destinationCircuitProbeKey } from './keys.js';
import {
  ABORT_CIRCUIT_PROBE_SCRIPT,
  CIRCUIT_ADMISSION_SCRIPT,
  CIRCUIT_RECORD_OUTCOME_SCRIPT,
} from './lua-scripts.js';

export type CoordinatedCircuitState = 'closed' | 'open' | 'half_open';

export interface AdmitDestinationCircuitInput {
  destinationId: string;
  now: Date;
  /** Mirrors `CircuitBreakerPolicy.cooldownMs`. */
  cooldownMs: number;
  /** How long a granted half-open probe lock is held before a crashed
   * prober's lock is considered abandoned and another worker may probe. */
  probeLeaseMs: number;
  /** Opaque, unique per admission attempt — becomes the probe lock's
   * value if this call is granted the probe. */
  token: string;
}

export interface CircuitAdmission {
  allowed: boolean;
  state: CoordinatedCircuitState;
  /** Non-null iff this call is the current half-open probe holder — pass
   * through unchanged to `recordDestinationCircuitOutcome`. */
  probeToken: string | null;
  /** Only meaningful when `allowed` is `false`: a scheduling hint for
   * when this destination might next accept a request (end of cooldown,
   * or the current probe lock's remaining TTL). */
  retryAfterMs: number;
}

export async function admitDestinationCircuit(
  client: Redis,
  input: AdmitDestinationCircuitInput,
): Promise<CircuitAdmission> {
  const result = (await client.eval(
    CIRCUIT_ADMISSION_SCRIPT,
    2,
    destinationCircuitKey(input.destinationId),
    destinationCircuitProbeKey(input.destinationId),
    input.now.getTime(),
    input.cooldownMs,
    input.probeLeaseMs,
    input.token,
  )) as [number, CoordinatedCircuitState, string, number];

  return {
    allowed: result[0] === 1,
    state: result[1],
    probeToken: result[2] === '' ? null : result[2],
    retryAfterMs: result[3],
  };
}

export interface RecordDestinationCircuitOutcomeInput {
  destinationId: string;
  now: Date;
  success: boolean;
  /** Mirrors `CircuitBreakerPolicy.failureThreshold`. */
  failureThreshold: number;
  /** From `CircuitAdmission.probeToken` — `null` for a normal
   * closed-state execution. */
  probeToken: string | null;
  /** Housekeeping TTL (seconds) for the circuit HASH. */
  stateTtlSeconds: number;
}

export type CircuitTransition =
  'closed_to_open' | 'open_to_half_open' | 'half_open_to_closed' | 'half_open_to_open' | null;

export interface RecordCircuitOutcomeResult {
  state: CoordinatedCircuitState;
  /** `null` if this outcome didn't change the circuit's state. */
  transition: CircuitTransition;
}

export async function recordDestinationCircuitOutcome(
  client: Redis,
  input: RecordDestinationCircuitOutcomeInput,
): Promise<RecordCircuitOutcomeResult> {
  const result = (await client.eval(
    CIRCUIT_RECORD_OUTCOME_SCRIPT,
    2,
    destinationCircuitKey(input.destinationId),
    destinationCircuitProbeKey(input.destinationId),
    input.now.getTime(),
    input.success ? 1 : 0,
    input.failureThreshold,
    input.probeToken ?? '',
    input.stateTtlSeconds,
  )) as [CoordinatedCircuitState, string];

  return { state: result[0], transition: (result[1] || null) as CircuitTransition };
}

/**
 * Releases a granted half-open probe lock without recording any
 * success/failure — for aborting an admitted probe that never actually
 * executed (see `ABORT_CIRCUIT_PROBE_SCRIPT`). A no-op (returns `false`)
 * if this token no longer owns the lock.
 */
export async function abortDestinationCircuitProbe(
  client: Redis,
  destinationId: string,
  probeToken: string,
): Promise<boolean> {
  const result = await client.eval(
    ABORT_CIRCUIT_PROBE_SCRIPT,
    1,
    destinationCircuitProbeKey(destinationId),
    probeToken,
  );
  return result === 1;
}

/** Current coordinated state, for observability/debugging — not on any
 * admission-decision path (that always goes through `admitDestinationCircuit`,
 * which applies the OPEN -> HALF_OPEN transition atomically as part of
 * the check itself). */
export async function getDestinationCircuitState(
  client: Redis,
  destinationId: string,
): Promise<CoordinatedCircuitState> {
  const state = await client.hget(destinationCircuitKey(destinationId), 'state');
  return (state ?? 'closed') as CoordinatedCircuitState;
}
