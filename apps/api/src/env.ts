import { z } from 'zod';

/**
 * API runtime configuration, validated at startup. Fail fast rather than
 * limping along with an invalid/missing value.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().positive().default(8080),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  ENCRYPTION_KEY: z
    .string()
    .min(1, 'ENCRYPTION_KEY is required to protect persisted secrets at rest'),
  /** docs/06-SECURITY.md "Oversized payload": bounded request body, reject
   * while reading. No specific byte count is documented; 1 MiB is a
   * reasonable default for typical provider webhook payloads. */
  INGEST_MAX_BODY_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(1024 * 1024),
  /** Governs Fastify's `trustProxy` (docs/06-SECURITY.md "Authentication
   * rate limiting"): whether `request.ip` is resolved from
   * `X-Forwarded-For`/`X-Real-IP`. Only enable this behind a deployment's
   * own trusted reverse proxy — never on a directly-internet-facing
   * instance, or any client can spoof its rate-limit identity. */
  TRUST_PROXY: z.coerce.boolean().default(false),
  /** Authentication rate limiting (ADR-011) — token-bucket parameters
   * shared by both the `ip:` and `prefix:` dimensions (`apps/api/src/
   * auth.ts`). Conservative dev-friendly defaults; tune per deployment. */
  AUTH_RATE_LIMIT_PER_SECOND: z.coerce.number().positive().default(5),
  AUTH_RATE_LIMIT_BURST_MULTIPLIER: z.coerce.number().positive().default(10),
  AUTH_RATE_LIMIT_BUCKET_TTL_SECONDS: z.coerce.number().int().positive().default(300),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid API environment configuration:\n${issues}`);
  }
  return result.data;
}
