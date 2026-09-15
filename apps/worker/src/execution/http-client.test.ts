import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { sendHttpRequest } from './http-client.js';

/**
 * Real local HTTP servers, real timers/timeouts (deliberately small
 * values) — no Postgres/Redis needed. Fake timers are not used here since
 * this exercises real socket/timeout behavior end-to-end, per
 * docs/07-TESTING.md's "fake HTTP destination" pattern.
 */
let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

function listen(handler: Handler): Promise<string> {
  server = createServer(handler);
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      if (address === null || typeof address === 'string') throw new Error('unexpected address');
      resolve(`http://127.0.0.1:${String(address.port)}`);
    });
  });
}

const baseInput = {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: Buffer.from('{"hello":"world"}'),
  responseTimeoutMs: 2000,
  totalTimeoutMs: 2000,
  maxResponseBodyBytes: 65536,
};

describe('sendHttpRequest', () => {
  it('captures status, headers, and body for a normal response', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-custom': 'abc' });
      res.end('ok');
    });

    const result = await sendHttpRequest({ ...baseInput, url });

    expect(result.kind).toBe('response');
    if (result.kind !== 'response') throw new Error('expected response');
    expect(result.statusCode).toBe(200);
    expect(result.headers['x-custom']).toBe('abc');
    expect(result.body.toString()).toBe('ok');
    expect(result.bodyTruncated).toBe(false);
  });

  it('sends the request method, headers, and body as given', async () => {
    let received: {
      method?: string;
      headers?: Record<string, string | string[] | undefined>;
      body?: string;
    } = {};
    const url = await listen((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        received = { method: req.method, headers: req.headers, body: raw };
        res.writeHead(200);
        res.end();
      });
    });

    await sendHttpRequest({ ...baseInput, url, headers: { 'x-relay-attempt': '1' } });

    expect(received.method).toBe('POST');
    expect(received.headers?.['x-relay-attempt']).toBe('1');
    expect(received.body).toBe('{"hello":"world"}');
  });

  it('truncates a response body exceeding the configured maximum', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.end('x'.repeat(1000));
    });

    const result = await sendHttpRequest({ ...baseInput, url, maxResponseBodyBytes: 100 });

    expect(result.kind).toBe('response');
    if (result.kind !== 'response') throw new Error('expected response');
    expect(result.body.length).toBe(100);
    expect(result.bodyTruncated).toBe(true);
  });

  it('never buffers more than the configured maximum, even for a huge response', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      // Stream well beyond the bound in chunks rather than one large buffer.
      const chunk = Buffer.alloc(8192, 'y');
      let written = 0;
      const interval = setInterval(() => {
        if (written >= 2_000_000 || res.destroyed) {
          clearInterval(interval);
          res.end();
          return;
        }
        res.write(chunk);
        written += chunk.length;
      }, 0);
    });

    const result = await sendHttpRequest({ ...baseInput, url, maxResponseBodyBytes: 500 });

    expect(result.kind).toBe('response');
    if (result.kind !== 'response') throw new Error('expected response');
    expect(result.body.length).toBe(500);
    expect(result.bodyTruncated).toBe(true);
  });

  it('omits set-cookie from captured response headers', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200, { 'set-cookie': 'session=abc123' });
      res.end();
    });

    const result = await sendHttpRequest({ ...baseInput, url });

    expect(result.kind).toBe('response');
    if (result.kind !== 'response') throw new Error('expected response');
    expect(result.headers['set-cookie']).toBeUndefined();
  });

  it('does not follow a 3xx redirect — reports it as-received', async () => {
    let secondServerHit = false;
    const targetUrl = await listen((req, res) => {
      secondServerHit = true;
      res.writeHead(200);
      res.end('should not be reached');
    });

    server?.close();
    const url = await listen((req, res) => {
      res.writeHead(302, { location: targetUrl });
      res.end();
    });

    const result = await sendHttpRequest({ ...baseInput, url });

    expect(result.kind).toBe('response');
    if (result.kind !== 'response') throw new Error('expected response');
    expect(result.statusCode).toBe(302);
    expect(result.headers.location).toBe(targetUrl);
    expect(secondServerHit).toBe(false);
  });

  it('reports a response-phase timeout for a connection that never sends a response', async () => {
    const url = await listen(() => {
      /* never respond */
    });

    const result = await sendHttpRequest({ ...baseInput, url, responseTimeoutMs: 100 });

    expect(result.kind).toBe('timeout');
    if (result.kind !== 'timeout') throw new Error('expected timeout');
    expect(result.phase).toBe('response');
  });

  it('reports a total-phase timeout for a response that starts but never finishes', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.write('partial');
      // never res.end()
    });

    const result = await sendHttpRequest({
      ...baseInput,
      url,
      responseTimeoutMs: 2000,
      totalTimeoutMs: 150,
    });

    expect(result.kind).toBe('timeout');
    if (result.kind !== 'timeout') throw new Error('expected timeout');
    expect(result.phase).toBe('total');
  });

  it('a hanging endpoint does not block the caller beyond the configured timeout', async () => {
    const url = await listen(() => {
      /* never respond, never close the connection either */
    });

    const startedAt = Date.now();
    const result = await sendHttpRequest({ ...baseInput, url, responseTimeoutMs: 100 });
    const elapsedMs = Date.now() - startedAt;

    expect(result.kind).toBe('timeout');
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('reports a network_error for a connection refused', async () => {
    // Nothing listening on this port (high, unprivileged, and not a
    // fetch-forbidden port).
    const result = await sendHttpRequest({ ...baseInput, url: 'http://127.0.0.1:59999' });

    expect(result.kind).toBe('network_error');
  });
});
