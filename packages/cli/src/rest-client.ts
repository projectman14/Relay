/**
 * Thin REST client over Relay's existing, already-authenticated
 * inspection endpoints (docs/05-API.md "Deliveries") — the WebSocket
 * event envelope deliberately never carries the raw webhook payload or
 * headers (ADR-012 "no internal implementation detail... is ever a wire
 * event"), so `relay listen` fetches them the same way any other
 * authenticated client would: `GET /api/v1/deliveries/:id` for
 * method/content-type/safe headers, `GET .../payload` for the exact
 * original raw bytes. No new backend surface — this is the same
 * management API every other client uses.
 */

export class RelayApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface DeliveryDetail {
  method: string;
  contentType: string | null;
  headers: Record<string, unknown>;
}

export interface DeliveryPayload {
  body: Buffer;
  contentType: string | null;
}

function authHeaders(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}` };
}

export async function fetchDeliveryDetail(
  relayUrl: URL,
  apiKey: string,
  deliveryId: string,
): Promise<DeliveryDetail> {
  const url = new URL(`/api/v1/deliveries/${encodeURIComponent(deliveryId)}`, relayUrl);
  const res = await fetch(url, { headers: authHeaders(apiKey) });
  if (!res.ok) {
    throw new RelayApiError(`GET ${url.pathname} failed with ${res.status}`, res.status);
  }
  const body = (await res.json()) as {
    event: { method: string; contentType: string | null; headers: Record<string, unknown> };
  };
  return {
    method: body.event.method,
    contentType: body.event.contentType,
    headers: body.event.headers,
  };
}

export async function fetchDeliveryPayload(
  relayUrl: URL,
  apiKey: string,
  deliveryId: string,
): Promise<DeliveryPayload> {
  const url = new URL(`/api/v1/deliveries/${encodeURIComponent(deliveryId)}/payload`, relayUrl);
  const res = await fetch(url, { headers: authHeaders(apiKey) });
  if (!res.ok) {
    throw new RelayApiError(`GET ${url.pathname} failed with ${res.status}`, res.status);
  }
  const arrayBuffer = await res.arrayBuffer();
  return {
    body: Buffer.from(arrayBuffer),
    contentType: res.headers.get('content-type'),
  };
}
