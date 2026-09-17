/**
 * Fresh-installation bootstrap — docs/12-DEVELOPMENT.md "Bootstrap".
 *
 * There is no `/api/v1/projects` endpoint, and `POST /api/v1/api-keys`
 * itself requires an authenticated API key (`apps/api/src/api-keys/
 * route.ts`) — so a fresh installation has no product-facing way to
 * obtain its first credential. This script is that one-time provisioning
 * step, invoked as `pnpm bootstrap` (root) or `pnpm --filter @relay/api
 * bootstrap`.
 *
 * It reuses the exact same key generation (`./key-format.js`) and
 * hashing (`./auth.js`'s `hashApiKey`) every other management key goes
 * through — the bootstrap key is indistinguishable, in the database,
 * from one created normally via `POST /api/v1/api-keys` afterward. No
 * second key format or authentication mechanism is introduced.
 *
 * Idempotency: `@relay/db`'s `bootstrapFirstProjectAndKey` treats "does
 * any project already exist" as this installation's bootstrapped signal
 * — see that function's doc comment for the full reasoning and its
 * documented limitation (not race-proof against two invocations at the
 * exact same instant; not a concern this PR adds schema to prevent).
 * Running this script again after a successful bootstrap prints the
 * existing project count and creates nothing.
 *
 * The plaintext key is printed to stdout exactly once, here, and is
 * never persisted anywhere — once this process exits, Relay cannot
 * recover or redisplay it (same guarantee as `POST /api/v1/api-keys`).
 */

import { bootstrapFirstProjectAndKey, closeDb, createDb } from '@relay/db';

import { hashApiKey } from './auth.js';
import { loadEnv } from './env.js';
import { generateApiKey } from './key-format.js';

export interface RunBootstrapOptions {
  projectName?: string;
  apiKeyName?: string;
  now?: Date;
}

export type RunBootstrapResult =
  | {
      outcome: 'bootstrapped';
      projectId: string;
      projectName: string;
      apiKeyId: string;
      rawKey: string;
    }
  | { outcome: 'already_bootstrapped'; existingProjectCount: number };

const DEFAULT_PROJECT_NAME = 'Default Project';
const DEFAULT_API_KEY_NAME = 'Bootstrap Key';

/**
 * The testable core: no process I/O, no `process.exit`. Generates the
 * key and delegates the atomic check-and-create to `@relay/db`.
 */
export async function runBootstrap(
  db: Parameters<typeof bootstrapFirstProjectAndKey>[0],
  options: RunBootstrapOptions = {},
): Promise<RunBootstrapResult> {
  const { rawKey, keyPrefix } = generateApiKey();

  const result = await bootstrapFirstProjectAndKey(db, {
    projectName: options.projectName ?? DEFAULT_PROJECT_NAME,
    apiKeyName: options.apiKeyName ?? DEFAULT_API_KEY_NAME,
    keyHash: hashApiKey(rawKey),
    keyPrefix,
    now: options.now ?? new Date(),
  });

  if (result.outcome === 'already_bootstrapped') {
    return result;
  }

  return {
    outcome: 'bootstrapped',
    projectId: result.project.id,
    projectName: result.project.name,
    apiKeyId: result.apiKey.id,
    rawKey,
  };
}

function printResult(result: RunBootstrapResult): void {
  if (result.outcome === 'already_bootstrapped') {
    console.log('Relay is already bootstrapped.');
    console.log(
      `  ${String(result.existingProjectCount)} project(s) already exist — not creating a new project or API key.`,
    );
    console.log('');
    console.log('To create an additional key for an existing project, authenticate with an');
    console.log('existing key and call POST /api/v1/api-keys.');
    return;
  }

  console.log('Bootstrap complete.');
  console.log('');
  console.log(`  Project:      ${result.projectName} (${result.projectId})`);
  console.log(`  API key id:   ${result.apiKeyId}`);
  console.log('');
  console.log('  API key — shown once, never stored, save it now:');
  console.log('');
  console.log(`    ${result.rawKey}`);
  console.log('');
  console.log('  Use it as: Authorization: Bearer <key>');
}

async function main(): Promise<void> {
  const env = loadEnv();
  const dbHandle = createDb({ url: env.DATABASE_URL });
  try {
    const result = await runBootstrap(dbHandle.db, {
      projectName: process.env.BOOTSTRAP_PROJECT_NAME,
      apiKeyName: process.env.BOOTSTRAP_API_KEY_NAME,
    });
    printResult(result);
  } finally {
    await closeDb(dbHandle);
  }
}

// Only run when executed directly (`tsx src/bootstrap.ts` / `node
// dist/bootstrap.js`), never when imported by tests.
const isMain = import.meta.url === `file://${process.argv[1] ?? ''}`;
if (isMain) {
  main().catch((error: unknown) => {
    console.error('Bootstrap failed:', error);
    process.exit(1);
  });
}
