import { CommanderError } from 'commander';
import { describe, expect, it, vi } from 'vitest';

import type { ListenConfig } from './config.js';
import { createProgram } from './program.js';

/** Commander calls `process.exit()` on a parse error by default — never
 * acceptable inside a test process. `.exitOverride()` makes it throw a
 * `CommanderError` instead, which these tests catch directly. */
function buildTestable(onStarted?: (handle: unknown) => void, startListenFn?: unknown) {
  const program = createProgram({
    onStarted: onStarted as never,
    startListenFn: startListenFn as never,
    // Never register real process signal handlers from a test.
    onSignal: () => {},
    exit: () => {},
  });
  program.exitOverride();
  program.configureOutput({ writeErr: () => {} });
  for (const command of program.commands) {
    command.exitOverride();
    command.configureOutput({ writeErr: () => {} });
  }
  return program;
}

function fakeStartListen() {
  return vi.fn((_config: ListenConfig, _deps: unknown) => ({
    metrics: {
      connectionAttempts: 0,
      reconnects: 0,
      eventsReceived: 0,
      eventsFiltered: 0,
      eventsForwarded: 0,
      forwardingFailures: 0,
    },
    shutdown: () => Promise.resolve(),
  }));
}

describe('createProgram — command parsing', () => {
  it('requires a source-id argument', async () => {
    const program = buildTestable();
    await expect(
      program.parseAsync(['node', 'relay', 'listen', '--forward-to', 'http://localhost:3000']),
    ).rejects.toBeInstanceOf(CommanderError);
  });

  it('requires --forward-to', async () => {
    const program = buildTestable();
    await expect(program.parseAsync(['node', 'relay', 'listen', 'src_1'])).rejects.toBeInstanceOf(
      CommanderError,
    );
  });

  it('parses a valid full invocation and starts listening', async () => {
    let capturedConfig: ListenConfig | undefined;
    const startListenFn = vi.fn((config: ListenConfig) => {
      capturedConfig = config;
      return {
        metrics: {
          connectionAttempts: 0,
          reconnects: 0,
          eventsReceived: 0,
          eventsFiltered: 0,
          eventsForwarded: 0,
          forwardingFailures: 0,
        },
        shutdown: () => Promise.resolve(),
      };
    });
    const program = buildTestable(undefined, startListenFn);

    await program.parseAsync([
      'node',
      'relay',
      'listen',
      'src_123',
      '--forward-to',
      'http://localhost:3000/webhook',
      '--api-key',
      'relay_test_key',
      '--relay-url',
      'http://localhost:9000',
    ]);

    expect(startListenFn).toHaveBeenCalledTimes(1);
    expect(capturedConfig?.sourceId).toBe('src_123');
    expect(capturedConfig?.forwardTo.toString()).toBe('http://localhost:3000/webhook');
    expect(capturedConfig?.apiKey).toBe('relay_test_key');
    expect(capturedConfig?.relayUrl.hostname).toBe('localhost');
    expect(capturedConfig?.relayUrl.port).toBe('9000');
  });

  it('does not start listening when the API key is missing (config validation error)', async () => {
    const startListenFn = fakeStartListen();
    const program = buildTestable(undefined, startListenFn);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // No --api-key flag and no RELAY_API_KEY in this test's env.
    delete process.env.RELAY_API_KEY;
    await program.parseAsync([
      'node',
      'relay',
      'listen',
      'src_1',
      '--forward-to',
      'http://localhost:3000/webhook',
    ]);

    expect(startListenFn).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('does not start listening when --forward-to is an invalid URL', async () => {
    const startListenFn = fakeStartListen();
    const program = buildTestable(undefined, startListenFn);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await program.parseAsync([
      'node',
      'relay',
      'listen',
      'src_1',
      '--forward-to',
      'not-a-url',
      '--api-key',
      'relay_test_key',
    ]);

    expect(startListenFn).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('reads RELAY_API_KEY / RELAY_URL from the environment when flags are absent', async () => {
    let capturedConfig: ListenConfig | undefined;
    const startListenFn = vi.fn((config: ListenConfig) => {
      capturedConfig = config;
      return {
        metrics: {
          connectionAttempts: 0,
          reconnects: 0,
          eventsReceived: 0,
          eventsFiltered: 0,
          eventsForwarded: 0,
          forwardingFailures: 0,
        },
        shutdown: () => Promise.resolve(),
      };
    });
    const program = buildTestable(undefined, startListenFn);

    process.env.RELAY_API_KEY = 'relay_from_env';
    process.env.RELAY_URL = 'http://env-host.example:7000';
    try {
      await program.parseAsync([
        'node',
        'relay',
        'listen',
        'src_1',
        '--forward-to',
        'http://localhost:3000/webhook',
      ]);
    } finally {
      delete process.env.RELAY_API_KEY;
      delete process.env.RELAY_URL;
    }

    expect(capturedConfig?.apiKey).toBe('relay_from_env');
    expect(capturedConfig?.relayUrl.hostname).toBe('env-host.example');
  });
});
