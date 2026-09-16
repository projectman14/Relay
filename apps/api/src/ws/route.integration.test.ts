/**
 * Real-PostgreSQL, real-Redis, real-Fastify-app, real-WebSocket-client
 * integration tests for `GET /api/v1/events/stream` (ADR-012,
 * docs/05-API.md "WebSocket"). Uses `app.listen()` plus the `ws` package
 * as a real client — never `app.inject()` — since this endpoint's
 * behavior (the HTTP upgrade handshake, close codes, real heartbeats,
 * cross-instance propagation) is not observable through Fastify's
 * inject-based request simulation.
 */

import { schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, publishDeliveryEvent, type Redis } from '@relay/redis';
import { createDeliveryEvent } from '@relay/core';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { buildApp } from '../app.js';
import { hashApiKey } from '../auth.js';
import type { Env } from '../env.js';
import { generateApiKey } from '../key-format.js';

const { apiKeys, projects } = schema;

const ENCRYPTION_KEY = 'test-encryption-key-for-ws-tests';
const MIGRATIONS_FOLDER = '../../packages/db/migrations';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent' as Env['LOG_LEVEL'],
    API_HOST: '127.0.0.1',
    API_PORT: 0,
    DATABASE_URL: 'unused-buildApp-takes-a-handle-directly',
    REDIS_URL: 'unused-buildApp-takes-a-handle-directly',
    ENCRYPTION_KEY,
    INGEST_MAX_BODY_BYTES: 1024 * 1024,
    TRUST_PROXY: false,
    AUTH_RATE_LIMIT_PER_SECOND: 5,
    AUTH_RATE_LIMIT_BURST_MULTIPLIER: 10,
    AUTH_RATE_LIMIT_BUCKET_TTL_SECONDS: 300,
    WS_HEARTBEAT_INTERVAL_MS: 30_000,
    WS_AUTH_TIMEOUT_MS: 300,
    WS_MAX_CONNECTIONS_PER_PROJECT: 50,
    WS_MAX_TOTAL_CONNECTIONS: 500,
    WS_MAX_BUFFERED_BYTES: 1024 * 1024,
    WS_MAX_MESSAGE_BYTES: 4096,
    ...overrides,
  };
}

let dbHandle: RelayDbHandle;
let teardownDb: () => Promise<void>;

beforeAll(async () => {
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('ws-route'));
  await migrate(dbHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 30_000);

afterAll(async () => {
  await teardownDb();
});

async function insertProject(name = 'Test Project') {
  const [row] = await dbHandle.db.insert(projects).values({ name }).returning();
  return row!;
}

async function insertApiKey(
  projectId: string,
  overrides: Partial<typeof apiKeys.$inferInsert> = {},
): Promise<{ rawKey: string; id: string }> {
  const { rawKey, keyPrefix } = generateApiKey();
  const [row] = await dbHandle.db
    .insert(apiKeys)
    .values({ projectId, name: 'test key', keyHash: hashApiKey(rawKey), keyPrefix, ...overrides })
    .returning();
  return { rawKey, id: row!.id };
}

interface RunningApp {
  app: Awaited<ReturnType<typeof buildApp>>;
  wsUrl: string;
  redis: Redis;
  subscriber: Redis;
}

async function startApp(logicalDb: number, envOverrides: Partial<Env> = {}): Promise<RunningApp> {
  const redis = createRedisClient({ url: withLogicalDb(REDIS_URL, logicalDb) });
  const subscriber = createRedisClient({ url: withLogicalDb(REDIS_URL, logicalDb) });
  await redis.connect();
  await subscriber.connect();
  // Each test gets a clean rate-limit bucket / scheduling state — several
  // tests in this file reuse the same logical DB across different
  // `startApp` calls (one app per test).
  await redis.flushdb();

  const app = await buildApp({
    env: testEnv(envOverrides),
    db: dbHandle,
    redis,
    wsRedisSubscriber: subscriber,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address() as AddressInfo;
  return { app, wsUrl: `ws://127.0.0.1:${address.port}/api/v1/events/stream`, redis, subscriber };
}

async function stopApp(running: RunningApp): Promise<void> {
  await running.app.close();
  disconnectRedis(running.redis);
  disconnectRedis(running.subscriber);
}

function rawDataToString(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/** Carries the rejection detail (`statusCode` for a pre-upgrade HTTP
 * rejection, `closeCode`/`reason` for a post-upgrade close) as a real
 * `Error` subclass rather than a plain object, so it satisfies
 * `@typescript-eslint/prefer-promise-reject-errors` while still working
 * with `.rejects.toMatchObject(...)`. */
class WsRejection extends Error {
  statusCode?: number;
  closeCode?: number;
  reason?: string;
}

/** Resolves once the socket is open, or rejects with a `WsRejection`
 * carrying `statusCode` if the server responded to the upgrade request
 * with a non-101 HTTP status (rejected before ever upgrading), or
 * `closeCode`/`reason` if it upgraded and then closed the connection
 * itself. */
function connect(
  url: string,
  options: { headers?: Record<string, string> } = {},
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: options.headers });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => {
      const err = new WsRejection('websocket upgrade rejected');
      err.statusCode = res.statusCode;
      reject(err);
    });
    ws.once('close', (code, reasonBuf) => {
      const err = new WsRejection('websocket closed');
      err.closeCode = code;
      err.reason = rawDataToString(reasonBuf);
      reject(err);
    });
    ws.once('error', () => {
      // 'close' or 'unexpected-response' also fires; avoid double-reject.
    });
  });
}

function waitForClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once('close', (code, reasonBuf) => resolve({ code, reason: rawDataToString(reasonBuf) }));
  });
}

function waitForMessage(ws: WebSocket, timeoutMs = 2000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for a message')), timeoutMs);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(rawDataToString(data)));
    });
  });
}

const apps: RunningApp[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
  }
  for (const running of apps.splice(0)) {
    await stopApp(running);
  }
});

describe('authentication', () => {
  it('5. a valid key via the Authorization header connects immediately', async () => {
    const running = await startApp(15);
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const ws = await connect(running.wsUrl, { headers: { authorization: `Bearer ${rawKey}` } });
    sockets.push(ws);
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it('2. an invalid key via the header is rejected with HTTP 401 before upgrading', async () => {
    const running = await startApp(15);
    apps.push(running);

    await expect(
      connect(running.wsUrl, { headers: { authorization: 'Bearer relay_bogus_nope' } }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it('3. a revoked key is rejected with HTTP 401', async () => {
    const running = await startApp(15);
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id, { revokedAt: new Date() });

    await expect(
      connect(running.wsUrl, { headers: { authorization: `Bearer ${rawKey}` } }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it('4. an expired key is rejected with HTTP 401', async () => {
    const running = await startApp(15);
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id, { expiresAt: new Date(Date.now() - 1000) });

    await expect(
      connect(running.wsUrl, { headers: { authorization: `Bearer ${rawKey}` } }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it('1 & 5. the browser first-message fallback authenticates a connection with no header', async () => {
    const running = await startApp(15);
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const ws = new WebSocket(running.wsUrl);
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('unexpected-response', reject);
    });
    ws.send(JSON.stringify({ type: 'auth', token: rawKey }));

    // The connection stays open — it never gets a close frame.
    const stayedOpen = await Promise.race([
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 300)),
      waitForClose(ws).then(() => false),
    ]);
    expect(stayedOpen).toBe(true);
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it('1. no auth message within the timeout window closes the connection with 4401', async () => {
    const running = await startApp(15, { WS_AUTH_TIMEOUT_MS: 200 });
    apps.push(running);

    const ws = new WebSocket(running.wsUrl);
    sockets.push(ws);
    const closed = await waitForClose(ws);
    expect(closed.code).toBe(4401);
  });

  it('an invalid token in the first message closes the connection with 4401', async () => {
    const running = await startApp(15);
    apps.push(running);

    const ws = new WebSocket(running.wsUrl);
    sockets.push(ws);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'auth', token: 'relay_bogus_nope' }));

    const closed = await waitForClose(ws);
    expect(closed.code).toBe(4401);
  });

  it('a malformed first message (not JSON) closes the connection with 4401', async () => {
    const running = await startApp(15);
    apps.push(running);

    const ws = new WebSocket(running.wsUrl);
    sockets.push(ws);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.send('not json at all');

    const closed = await waitForClose(ws);
    expect(closed.code).toBe(4401);
  });

  it('6. the authentication rate limiter applies to WebSocket connection attempts', async () => {
    const running = await startApp(15, {
      AUTH_RATE_LIMIT_PER_SECOND: 1,
      AUTH_RATE_LIMIT_BURST_MULTIPLIER: 1,
    });
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    let sawRateLimited = false;
    for (let i = 0; i < 10; i++) {
      try {
        const ws = await connect(running.wsUrl, { headers: { authorization: `Bearer ${rawKey}` } });
        sockets.push(ws);
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 429) {
          sawRateLimited = true;
          break;
        }
      }
    }
    expect(sawRateLimited).toBe(true);
  });
});

describe('project isolation', () => {
  it('7, 8 & 9. a connection only ever receives events for its own authenticated project, never one selected by the client', async () => {
    const running = await startApp(15);
    apps.push(running);
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const { rawKey: keyA } = await insertApiKey(projectA.id);
    const { rawKey: keyB } = await insertApiKey(projectB.id);

    // A bogus `projectId` query parameter is not a real feature — never
    // accepted as an authorization mechanism (docs/06-SECURITY.md).
    const wsA = await connect(`${running.wsUrl}?projectId=${projectB.id}`, {
      headers: { authorization: `Bearer ${keyA}` },
    });
    const wsB = await connect(running.wsUrl, { headers: { authorization: `Bearer ${keyB}` } });
    sockets.push(wsA, wsB);

    const eventA = createDeliveryEvent(
      'delivery.succeeded',
      {
        id: 'del_a',
        eventId: 'evt_a',
        sourceId: 'src_a',
        destinationId: 'dest_a',
        status: 'succeeded',
        attemptCount: 1,
      },
      new Date(),
    );
    const msgA = waitForMessage(wsA);
    const neverForB = waitForMessage(wsB, 300).then(
      () => 'received',
      () => 'timed_out',
    );

    await publishDeliveryEvent(running.redis, { projectId: projectA.id, event: eventA });

    expect(await msgA).toEqual(eventA);
    // wsA's connection is still scoped to projectA (its authenticated
    // project) despite the bogus query parameter — proven by receiving
    // exactly the projectA event above.
    expect(await neverForB).toBe('timed_out');
  });
});

describe('connection limits', () => {
  it('27. rejects a connection over the total connection limit with HTTP 503 (header path)', async () => {
    const running = await startApp(15, { WS_MAX_TOTAL_CONNECTIONS: 1 });
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const first = await connect(running.wsUrl, { headers: { authorization: `Bearer ${rawKey}` } });
    sockets.push(first);

    await expect(
      connect(running.wsUrl, { headers: { authorization: `Bearer ${rawKey}` } }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it('27. rejects a connection over the per-project connection limit, independent of other projects', async () => {
    const running = await startApp(15, { WS_MAX_CONNECTIONS_PER_PROJECT: 1 });
    apps.push(running);
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const { rawKey: keyA } = await insertApiKey(projectA.id);
    const { rawKey: keyB } = await insertApiKey(projectB.id);

    const first = await connect(running.wsUrl, { headers: { authorization: `Bearer ${keyA}` } });
    sockets.push(first);

    await expect(
      connect(running.wsUrl, { headers: { authorization: `Bearer ${keyA}` } }),
    ).rejects.toMatchObject({ statusCode: 503 });

    // A different project is unaffected by projectA's limit.
    const second = await connect(running.wsUrl, { headers: { authorization: `Bearer ${keyB}` } });
    sockets.push(second);
    expect(second.readyState).toBe(WebSocket.OPEN);
  });

  it('32. an oversized frame is rejected safely without crashing the server', async () => {
    const running = await startApp(15, { WS_MAX_MESSAGE_BYTES: 16 });
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    // No header — takes the first-message path so this is a POST-upgrade
    // application message @fastify/websocket's maxPayload gates.
    const ws = new WebSocket(running.wsUrl);
    sockets.push(ws);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'auth', token: 'x'.repeat(1000) }));

    const closed = await waitForClose(ws);
    expect(closed.code).toBeDefined();

    // The server itself is unaffected — a subsequent well-formed
    // connection still works.
    const healthy = await connect(running.wsUrl, {
      headers: { authorization: `Bearer ${rawKey}` },
    });
    sockets.push(healthy);
    expect(healthy.readyState).toBe(WebSocket.OPEN);
  });
});

describe('event delivery', () => {
  it('receives a well-formed delivery event exactly as published, unwrapped (no projectId leaked into the payload)', async () => {
    const running = await startApp(15);
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const ws = await connect(running.wsUrl, { headers: { authorization: `Bearer ${rawKey}` } });
    sockets.push(ws);

    const event = createDeliveryEvent(
      'delivery.pending',
      {
        id: 'del_1',
        eventId: 'evt_1',
        sourceId: 'src_1',
        destinationId: 'dest_1',
        status: 'pending',
        attemptCount: 0,
      },
      new Date(),
    );
    const messagePromise = waitForMessage(ws);
    await publishDeliveryEvent(running.redis, { projectId: project.id, event });

    const received = await messagePromise;
    expect(received).toEqual(event);
    expect(received).not.toHaveProperty('projectId');
  });

  it('33, 34 & 35. an event published while no client is connected is never redelivered on a later connection (no durable replay)', async () => {
    const running = await startApp(15);
    apps.push(running);
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const event = createDeliveryEvent(
      'delivery.succeeded',
      {
        id: 'del_missed',
        eventId: 'evt_1',
        sourceId: 'src_1',
        destinationId: 'dest_1',
        status: 'succeeded',
        attemptCount: 1,
      },
      new Date(),
    );
    await publishDeliveryEvent(running.redis, { projectId: project.id, event });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const ws = await connect(running.wsUrl, { headers: { authorization: `Bearer ${rawKey}` } });
    sockets.push(ws);

    await expect(waitForMessage(ws, 300)).rejects.toThrow();
  });
});

describe('multi-instance propagation', () => {
  it('22 & 23. two API instances deliver the same project event to their own connected clients via Redis, and stay project-isolated', async () => {
    const instanceA = await startApp(10);
    const instanceB = await startApp(10);
    apps.push(instanceA, instanceB);

    const projectA = await insertProject('multi-a');
    const projectB = await insertProject('multi-b');
    const { rawKey: keyA } = await insertApiKey(projectA.id);
    const { rawKey: keyB } = await insertApiKey(projectB.id);

    // Client 1 connects to instance A, subscribed to projectA.
    const client1 = await connect(instanceA.wsUrl, {
      headers: { authorization: `Bearer ${keyA}` },
    });
    // Client 2 connects to instance B, subscribed to projectA as well —
    // proving cross-instance delivery, not just cross-connection.
    const client2 = await connect(instanceB.wsUrl, {
      headers: { authorization: `Bearer ${keyA}` },
    });
    // Client 3 connects to instance B, subscribed to a different
    // project — proving isolation still holds across instances.
    const client3 = await connect(instanceB.wsUrl, {
      headers: { authorization: `Bearer ${keyB}` },
    });
    sockets.push(client1, client2, client3);

    const event = createDeliveryEvent(
      'delivery.dead',
      {
        id: 'del_multi',
        eventId: 'evt_1',
        sourceId: 'src_1',
        destinationId: 'dest_1',
        status: 'dead',
        attemptCount: 8,
      },
      new Date(),
    );

    const msg1 = waitForMessage(client1);
    const msg2 = waitForMessage(client2);
    const neverFor3 = waitForMessage(client3, 300).then(
      () => 'received',
      () => 'timed_out',
    );

    // Published through instance A's Redis command client — instance B
    // never talks to instance A directly, only through Redis.
    await publishDeliveryEvent(instanceA.redis, { projectId: projectA.id, event });

    expect(await msg1).toEqual(event);
    expect(await msg2).toEqual(event);
    expect(await neverFor3).toBe('timed_out');
  });
});
