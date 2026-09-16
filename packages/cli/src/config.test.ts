import { describe, expect, it } from 'vitest';

import { ConfigError, DEFAULT_RELAY_URL, resolveListenConfig } from './config.js';
import { ForwardUrlValidationError } from './url-validation.js';

const BASE_CLI = { forwardTo: 'http://localhost:3000/webhook', apiKey: 'relay_test_key' };

describe('resolveListenConfig', () => {
  it('requires a source ID', () => {
    expect(() => resolveListenConfig('', BASE_CLI, {})).toThrow(ConfigError);
    expect(() => resolveListenConfig('   ', BASE_CLI, {})).toThrow(ConfigError);
  });

  it('requires --forward-to', () => {
    expect(() => resolveListenConfig('src_1', { apiKey: 'k' }, {})).toThrow(ConfigError);
  });

  it('requires an API key (missing from both flag and env)', () => {
    expect(() =>
      resolveListenConfig('src_1', { forwardTo: 'http://localhost:3000/hook' }, {}),
    ).toThrow(ConfigError);
  });

  it('rejects an invalid --forward-to URL', () => {
    expect(() => resolveListenConfig('src_1', { ...BASE_CLI, forwardTo: 'not a url' }, {})).toThrow(
      ForwardUrlValidationError,
    );
  });

  it('uses the default relay URL when neither flag nor env is set', () => {
    const config = resolveListenConfig('src_1', BASE_CLI, {});
    expect(config.relayUrl.toString()).toBe(`${DEFAULT_RELAY_URL}/`);
  });

  it('derives the WebSocket URL from the relay URL', () => {
    const config = resolveListenConfig(
      'src_1',
      { ...BASE_CLI, relayUrl: 'http://example.com:9000' },
      {},
    );
    expect(config.wsUrl.toString()).toBe('ws://example.com:9000/api/v1/events/stream');
  });

  it('derives wss:// from an https relay URL', () => {
    const config = resolveListenConfig(
      'src_1',
      { ...BASE_CLI, relayUrl: 'https://relay.example.com' },
      {},
    );
    expect(config.wsUrl.protocol).toBe('wss:');
  });

  describe('precedence: CLI flags > environment variables > defaults', () => {
    it('CLI flag wins over env var for apiKey', () => {
      const config = resolveListenConfig(
        'src_1',
        { forwardTo: BASE_CLI.forwardTo, apiKey: 'from-flag' },
        { RELAY_API_KEY: 'from-env' },
      );
      expect(config.apiKey).toBe('from-flag');
    });

    it('falls back to env var when the flag is absent', () => {
      const config = resolveListenConfig(
        'src_1',
        { forwardTo: BASE_CLI.forwardTo },
        { RELAY_API_KEY: 'from-env' },
      );
      expect(config.apiKey).toBe('from-env');
    });

    it('CLI flag wins over env var for relayUrl', () => {
      const config = resolveListenConfig(
        'src_1',
        { ...BASE_CLI, relayUrl: 'http://flag.example.com' },
        { RELAY_URL: 'http://env.example.com' },
      );
      expect(config.relayUrl.hostname).toBe('flag.example.com');
    });

    it('falls back to RELAY_URL env var when the flag is absent', () => {
      const config = resolveListenConfig('src_1', BASE_CLI, {
        RELAY_URL: 'http://env.example.com',
      });
      expect(config.relayUrl.hostname).toBe('env.example.com');
    });

    it('falls back to the default when neither flag nor env is set', () => {
      const config = resolveListenConfig('src_1', BASE_CLI, {});
      expect(config.relayUrl.hostname).toBe('localhost');
    });

    it('an explicitly empty flag value falls through to env, not treated as "set"', () => {
      const config = resolveListenConfig(
        'src_1',
        { ...BASE_CLI, apiKey: '' },
        { RELAY_API_KEY: 'from-env' },
      );
      expect(config.apiKey).toBe('from-env');
    });
  });
});
