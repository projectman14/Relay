/**
 * The worker's only HTTP surface: `GET /metrics`, `GET /healthz`,
 * `GET /readyz`. Plain `node:http` rather than pulling in a framework —
 * three read-only routes don't justify one.
 *
 * `/healthz` — process liveness only ("is the event loop alive enough to
 * answer this"). No dependency checks; always 200 while the process is
 * up. Usable as a liveness probe: an orchestrator restarting the process
 * on `/healthz` failure is the right response to a genuinely wedged
 * event loop, never to a dependency being temporarily down.
 *
 * `/readyz` — "is this worker capable of doing useful delivery work right
 * now." Deliberately NOT the same semantics as `apps/api`'s `/readyz`
 * (docs/08-OBSERVABILITY.md "Health": "designed per runtime"): the API's
 * core job (durable ingestion) is specifically architected to not need
 * Redis, so its readiness only requires PostgreSQL. The worker's core
 * job (claiming and executing deliveries) genuinely needs both —
 * `claimReadyDeliveries` needs Redis for candidates, and destination
 * admission fails *closed* when Redis is unavailable
 * (docs/04-DELIVERY-ENGINE.md "Redis failure policy"), so a worker
 * without Redis cannot execute any delivery even though PostgreSQL is
 * fine. Both dependencies are therefore required for `/readyz` here.
 * Each check is bounded (`READYZ_CHECK_TIMEOUT_MS`) so a dependency
 * that's reachable-but-hanging still produces a prompt `503`, never an
 * indefinitely blocked request.
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { Registry } from 'prom-client';

export interface WorkerReadinessResult {
  postgres: boolean;
  redis: boolean;
}

export type CheckWorkerReadiness = () => Promise<WorkerReadinessResult>;

const READYZ_CHECK_TIMEOUT_MS = 2000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      setTimeout(() => resolve(onTimeout), timeoutMs);
    }),
  ]);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function startMetricsServer(
  registry: Registry,
  checkReady: CheckWorkerReadiness,
  port: number,
  host = '0.0.0.0',
): Server {
  const server = createServer((req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(404);
      res.end();
      return;
    }

    if (req.url === '/metrics') {
      registry
        .metrics()
        .then((body) => {
          res.writeHead(200, { 'content-type': registry.contentType });
          res.end(body);
        })
        .catch(() => {
          res.writeHead(500);
          res.end();
        });
      return;
    }

    if (req.url === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (req.url === '/readyz') {
      withTimeout(checkReady(), READYZ_CHECK_TIMEOUT_MS, { postgres: false, redis: false })
        .then(({ postgres, redis }) => {
          const ready = postgres && redis;
          sendJson(res, ready ? 200 : 503, {
            status: ready ? 'ready' : 'not-ready',
            dependencies: {
              postgres: postgres ? 'up' : 'down',
              redis: redis ? 'up' : 'down',
            },
          });
        })
        .catch(() => {
          sendJson(res, 503, {
            status: 'not-ready',
            dependencies: { postgres: 'down', redis: 'down' },
          });
        });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.listen(port, host);
  return server;
}

export function stopMetricsServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
