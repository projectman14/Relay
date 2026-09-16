/**
 * Commander program construction, separated from `index.ts`'s
 * side-effecting `parseAsync(process.argv)` call so command parsing
 * (required source ID, required `--forward-to`, option names) is
 * directly testable without spawning a process or touching real argv.
 */

import { Command } from 'commander';

import { startListen, type ListenHandle } from './commands/listen.js';
import { ConfigError, resolveListenConfig } from './config.js';
import { createCliLogger } from './logger.js';
import { wireShutdown, type WireShutdownOptions } from './shutdown.js';
import { ForwardUrlValidationError } from './url-validation.js';

export interface CreateProgramOptions {
  /** Injectable for tests — defaults to `startListen`. */
  startListenFn?: typeof startListen;
  /** Called once `relay listen` has resolved config and started —
   * tests use this to observe the resulting handle without needing a
   * real WebSocket connection. */
  onStarted?: (handle: ListenHandle) => void;
  /** Injectable for tests — defaults to real `process.on`/`process.exit`
   * (see `wireShutdown`). Tests MUST override `on` to a no-op; otherwise
   * `relay listen`'s action handler registers real `SIGINT`/`SIGTERM`
   * listeners on the actual test process. */
  onSignal?: WireShutdownOptions['on'];
  exit?: WireShutdownOptions['exit'];
}

export function createProgram(options: CreateProgramOptions = {}): Command {
  const startListenFn = options.startListenFn ?? startListen;
  const program = new Command();

  program.name('relay').description('Relay developer CLI').version('0.1.0');
  // Commander's default behavior calls `process.exit()` on a parse
  // error (missing required argument/option, etc.) — fine for the real
  // CLI, but it would kill the test runner. `program.test.ts` calls
  // `.exitOverride()` on the returned program before parsing so it can
  // catch the resulting `CommanderError` instead.

  program
    .command('listen')
    .description('Forward webhook events for a Relay source to a local HTTP server')
    .argument('<source-id>', 'the Relay source ID to listen for')
    .requiredOption('--forward-to <url>', 'local URL to forward matching webhook events to')
    .option('--api-key <key>', 'Relay management API key (or set RELAY_API_KEY)')
    .option('--relay-url <url>', 'Relay API base URL (or set RELAY_URL)', undefined)
    .option('--json', 'emit structured JSON logs instead of pretty-printed output', false)
    .option('--log-level <level>', 'pino log level (trace/debug/info/warn/error)', undefined)
    .action((sourceId: string, cliOptions: Record<string, unknown>) => {
      let config;
      try {
        config = resolveListenConfig(sourceId, {
          forwardTo: cliOptions.forwardTo as string | undefined,
          apiKey: cliOptions.apiKey as string | undefined,
          relayUrl: cliOptions.relayUrl as string | undefined,
          json: cliOptions.json as boolean | undefined,
          logLevel: cliOptions.logLevel as string | undefined,
        });
      } catch (error) {
        if (error instanceof ConfigError || error instanceof ForwardUrlValidationError) {
          console.error(`relay listen: ${error.message}`);
          process.exitCode = 1;
          return;
        }
        throw error;
      }

      const logger = createCliLogger({ level: config.logLevel, json: config.json });
      const handle = startListenFn(config, { logger });
      wireShutdown({ handle, logger, on: options.onSignal, exit: options.exit });
      options.onStarted?.(handle);
    });

  return program;
}
