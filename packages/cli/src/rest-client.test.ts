import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { fetchDeliveryDetail, fetchDeliveryPayload, RelayApiError } from './rest-client.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

function listen(handler: Handler): Promise<URL> {
  const server = createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('unexpected address');
      resolve(new URL(`http://127.0.0.1:${String(address.port)}`));
    });
  });
}

describe('fetchDeliveryDetail', () => {
  it('sends the Authorization header and parses the response', async () => {
    let receivedAuth = '';
    let receivedPath = '';
    const relayUrl = await listen((req, res) => {
      receivedAuth = req.headers.authorization ?? '';
      receivedPath = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          delivery: { id: 'del_1' },
          event: { method: 'POST', contentType: 'application/json', headers: { 'x-a': 'b' } },
        }),
      );
    });

    const detail = await fetchDeliveryDetail(relayUrl, 'relay_test_key', 'del_1');
    expect(receivedAuth).toBe('Bearer relay_test_key');
    expect(receivedPath).toBe('/api/v1/deliveries/del_1');
    expect(detail).toEqual({
      method: 'POST',
      contentType: 'application/json',
      headers: { 'x-a': 'b' },
    });
  });

  it('throws RelayApiError with the status on a non-2xx response', async () => {
    const relayUrl = await listen((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    await expect(fetchDeliveryDetail(relayUrl, 'k', 'del_missing')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('throws a RelayApiError instance specifically', async () => {
    const relayUrl = await listen((_req, res) => {
      res.writeHead(401);
      res.end();
    });
    await expect(fetchDeliveryDetail(relayUrl, 'bad-key', 'del_1')).rejects.toBeInstanceOf(
      RelayApiError,
    );
  });
});

describe('fetchDeliveryPayload', () => {
  it('returns the exact raw bytes and the Content-Type header', async () => {
    const rawBody = Buffer.from('{"exact":"bytes"}');
    const relayUrl = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(rawBody);
    });

    const payload = await fetchDeliveryPayload(relayUrl, 'k', 'del_1');
    expect(payload.body).toEqual(rawBody);
    expect(payload.contentType).toBe('application/json');
  });

  it('preserves non-JSON binary-ish bodies byte-for-byte', async () => {
    const rawBody = Buffer.from([0x00, 0x01, 0xff, 0x10, 0x20]);
    const relayUrl = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(rawBody);
    });

    const payload = await fetchDeliveryPayload(relayUrl, 'k', 'del_1');
    expect(payload.body).toEqual(rawBody);
  });

  it('throws RelayApiError on a non-2xx response', async () => {
    const relayUrl = await listen((_req, res) => {
      res.writeHead(500);
      res.end();
    });
    await expect(fetchDeliveryPayload(relayUrl, 'k', 'del_1')).rejects.toMatchObject({
      status: 500,
    });
  });
});
