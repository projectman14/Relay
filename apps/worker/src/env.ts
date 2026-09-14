import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

  /**
   * Reconciliation config. docs/04-DELIVERY-ENGINE.md documents *that* a
   * reconciler must exist but not its exact interval/horizon/batch size —
   * these are reasonable development defaults, not production-critical
   * values mandated by the architecture. See
   * apps/worker/src/reconciliation/reconcile.ts for the invariant they
   * protect (every pending delivery must eventually become schedulable).
   */
  RECONCILIATION_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  /** How far into the future reconciliation proactively schedules due
   * work — bounds each run's PostgreSQL query instead of pulling in every
   * pending delivery regardless of how far out it's due. */
  RECONCILIATION_HORIZON_MS: z.coerce.number().int().positive().default(300_000),
  RECONCILIATION_BATCH_SIZE: z.coerce.number().int().positive().default(500),
  /** Safety bound on pages processed per reconciliation run, so one run
   * can never turn into an unbounded loop against PostgreSQL. */
  RECONCILIATION_MAX_BATCHES_PER_RUN: z.coerce.number().int().positive().default(20),

  METRICS_PORT: z.coerce.number().int().positive().default(9091),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid worker environment configuration:\n${issues}`);
  }
  return result.data;
}
