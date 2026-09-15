import { randomUUID } from 'node:crypto';

/**
 * A worker identity: stable for the process's lifetime, unique across
 * concurrently running worker processes (docs/04-DELIVERY-ENGINE.md
 * "Authoritative claim": `lease_owner` needs an identity that
 * distinguishes concurrent workers). A random UUID generated once at
 * startup satisfies both without embedding hostname/PID or other
 * host/system detail in something that ends up in logs and, via
 * `lease_owner`, in persisted data.
 */
export function generateWorkerId(): string {
  return `worker-${randomUUID()}`;
}
