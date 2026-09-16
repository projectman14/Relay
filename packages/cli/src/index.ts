#!/usr/bin/env node
/**
 * @relay/cli — developer CLI. Primary workflow: `relay listen
 * <source-id>`, forwarding Relay's existing WebSocket delivery events
 * (ADR-012) for one source to a local HTTP server (README "Quickstart").
 *
 * This file is a thin, side-effecting entrypoint only — see `program.ts`
 * for the testable Commander wiring.
 */

import { createProgram } from './program.js';

createProgram()
  .parseAsync(process.argv)
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
