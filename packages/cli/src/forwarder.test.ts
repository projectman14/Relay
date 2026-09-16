/**
 * Real local HTTP server, real `fetch` — matching docs/07-TESTING.md's
 * "prefer real infrastructure over mocks" convention already established
 * elsewhere in this codebase.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';

import { forwardWebhook, logForwardOutcome } from './forwarder.js';

const logger = pino({ level: 'silent' });
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

function listen(handler: Handler): Promise<URL> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks)));
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('unexpected address');
      resolve(new URL(`http://127.0.0.1:${String(address.port)}/webhook`));
    });
  });
}

const RAW_BODY = Buffer.from('{"hello":"world","amount":1234}');

function baseInput(forwardTo: URL, overrides: Partial<Parameters<typeof forwardWebhook>[0]> = {}) {
  return {
    forwardTo,
    method: 'POST',
    contentType: 'application/json',
    headers: {},
    body: RAW_BODY,
    eventId: 'evt_1',
    deliveryId: 'del_1',
    sourceId: 'src_1',
    ...overrides,
  };
}

describe('forwardWebhook', () => {
  it('preserves the raw body byte-for-byte', async () => {
    let receivedBody: Buffer | null = null;
    const url = await listen((_req, res, body) => {
      receivedBody = body;
      res.writeHead(200);
      res.end();
    });

    await forwardWebhook(baseInput(url));
    expect(receivedBody).toEqual(RAW_BODY);
  });

  it('preserves the original method', async () => {
    let receivedMethod = '';
    const url = await listen((req, res) => {
      receivedMethod = req.method ?? '';
      res.writeHead(200);
      res.end();
    });

    await forwardWebhook(baseInput(url, { method: 'POST' }));
    expect(receivedMethod).toBe('POST');
  });

  it('preserves the original Content-Type', async () => {
    let receivedContentType = '';
    const url = await listen((req, res) => {
      receivedContentType = req.headers['content-type'] ?? '';
      res.writeHead(200);
      res.end();
    });

    await forwardWebhook(baseInput(url, { contentType: 'application/vnd.custom+json' }));
    expect(receivedContentType).toBe('application/vnd.custom+json');
  });

  it('preserves safe original headers', async () => {
    let received: Record<string, unknown> = {};
    const url = await listen((req, res) => {
      received = req.headers;
      res.writeHead(200);
      res.end();
    });

    await forwardWebhook(
      baseInput(url, {
        headers: { 'x-webhook-signature': 'sha256=abc123', 'x-custom-header': 'value' },
      }),
    );
    expect(received['x-webhook-signature']).toBe('sha256=abc123');
    expect(received['x-custom-header']).toBe('value');
  });

  it('adds X-Relay-* headers', async () => {
    let received: Record<string, unknown> = {};
    const url = await listen((req, res) => {
      received = req.headers;
      res.writeHead(200);
      res.end();
    });

    await forwardWebhook(
      baseInput(url, { eventId: 'evt_x', deliveryId: 'del_x', sourceId: 'src_x' }),
    );
    expect(received['x-relay-event-id']).toBe('evt_x');
    expect(received['x-relay-delivery-id']).toBe('del_x');
    expect(received['x-relay-source-id']).toBe('src_x');
  });

  it('does not overwrite an equivalent customer header with the same name', async () => {
    let received: Record<string, unknown> = {};
    const url = await listen((req, res) => {
      received = req.headers;
      res.writeHead(200);
      res.end();
    });

    await forwardWebhook(
      baseInput(url, {
        headers: { 'x-relay-event-id': 'customer-defined-value' },
        eventId: 'evt_from_relay',
      }),
    );
    expect(received['x-relay-event-id']).toBe('customer-defined-value');
  });

  it('strips sensitive/redacted headers rather than forwarding "[REDACTED]"', async () => {
    let received: Record<string, unknown> = {};
    const url = await listen((req, res) => {
      received = req.headers;
      res.writeHead(200);
      res.end();
    });

    await forwardWebhook(
      baseInput(url, {
        headers: {
          authorization: '[REDACTED]',
          cookie: '[REDACTED]',
          'x-api-key': '[REDACTED]',
          'x-real-header': 'kept',
        },
      }),
    );
    expect(received.authorization).toBeUndefined();
    expect(received.cookie).toBeUndefined();
    expect(received['x-api-key']).toBeUndefined();
    expect(received['x-real-header']).toBe('kept');
  });

  it('strips hop-by-hop headers', async () => {
    let received: Record<string, unknown> = {};
    const url = await listen((req, res) => {
      received = req.headers;
      res.writeHead(200);
      res.end();
    });

    await forwardWebhook(
      baseInput(url, {
        headers: {
          connection: 'some-original-nonsense-value',
          'transfer-encoding': 'chunked',
          host: 'original-host.example',
        },
      }),
    );
    // The ORIGINAL header's value is never blindly forwarded — undici
    // manages its own `Connection` header for the new request/response
    // regardless of what the original webhook happened to send.
    expect(received.connection).not.toBe('some-original-nonsense-value');
    expect(received['transfer-encoding']).toBeUndefined();
    expect(received.host).not.toBe('original-host.example'); // fetch sets its own Host
  });

  it('classifies a 2xx response as success', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    const outcome = await forwardWebhook(baseInput(url));
    expect(outcome.kind).toBe('success');
  });

  it('classifies a 4xx response as client_error', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(400);
      res.end();
    });
    const outcome = await forwardWebhook(baseInput(url));
    expect(outcome.kind).toBe('client_error');
    if (outcome.kind === 'client_error') expect(outcome.status).toBe(400);
  });

  it('classifies a 5xx response as server_error', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(503);
      res.end();
    });
    const outcome = await forwardWebhook(baseInput(url));
    expect(outcome.kind).toBe('server_error');
    if (outcome.kind === 'server_error') expect(outcome.status).toBe(503);
  });

  it('does not follow a redirect', async () => {
    let redirectTargetHit = false;
    const url = await listen((req, res) => {
      if (req.url === '/webhook') {
        res.writeHead(302, { location: '/elsewhere' });
        res.end();
      } else {
        redirectTargetHit = true;
        res.writeHead(200);
        res.end();
      }
    });
    const outcome = await forwardWebhook(baseInput(url));
    expect(outcome.kind).toBe('redirect_not_followed');
    expect(redirectTargetHit).toBe(false);
  });

  it('classifies a connection failure as network_error', async () => {
    // Nothing listening on this port.
    const outcome = await forwardWebhook(baseInput(new URL('http://127.0.0.1:1')));
    expect(outcome.kind).toBe('network_error');
  });

  it('classifies a timeout as timeout, not network_error', async () => {
    const url = await listen((_req, _res) => {
      // Never responds.
    });
    const outcome = await forwardWebhook(baseInput(url, { timeoutMs: 50 }));
    expect(outcome.kind).toBe('timeout');
  });

  it('aborts when the provided external signal aborts', async () => {
    const url = await listen((_req, _res) => {
      // Never responds — only the external signal should end this.
    });
    const controller = new AbortController();
    const outcomePromise = forwardWebhook(
      baseInput(url, { timeoutMs: 5000, signal: controller.signal }),
    );
    controller.abort();
    const outcome = await outcomePromise;
    expect(outcome.kind).toBe('timeout');
  });

  it('logForwardOutcome does not throw for any outcome kind', () => {
    const context = { eventId: 'e', deliveryId: 'd', sourceId: 's' };
    expect(() =>
      logForwardOutcome(logger, { kind: 'success', status: 200, durationMs: 1 }, context),
    ).not.toThrow();
    expect(() =>
      logForwardOutcome(logger, { kind: 'client_error', status: 400, durationMs: 1 }, context),
    ).not.toThrow();
    expect(() =>
      logForwardOutcome(logger, { kind: 'server_error', status: 500, durationMs: 1 }, context),
    ).not.toThrow();
    expect(() =>
      logForwardOutcome(logger, { kind: 'redirect_not_followed', durationMs: 1 }, context),
    ).not.toThrow();
    expect(() =>
      logForwardOutcome(logger, { kind: 'timeout', durationMs: 1 }, context),
    ).not.toThrow();
    expect(() =>
      logForwardOutcome(
        logger,
        { kind: 'network_error', error: new Error('boom'), durationMs: 1 },
        context,
      ),
    ).not.toThrow();
  });
});
