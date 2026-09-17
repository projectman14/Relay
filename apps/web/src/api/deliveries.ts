import { API_BASE, apiFetch, apiFetchRaw } from './client';
import type {
  AttemptListResponse,
  DeliveryDetailResponse,
  DeliveryListResponse,
  ReplayResponse,
} from './types';

export interface ListDeliveriesParams {
  limit?: number;
  cursor?: string | null;
  status?: string;
  destinationId?: string;
  sourceId?: string;
}

function toQueryString(params: object): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params) as [
    string,
    string | number | undefined | null,
  ][]) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export function listDeliveries(params: ListDeliveriesParams): Promise<DeliveryListResponse> {
  return apiFetch<DeliveryListResponse>(`${API_BASE}/deliveries${toQueryString(params)}`);
}

export function getDelivery(deliveryId: string): Promise<DeliveryDetailResponse> {
  return apiFetch<DeliveryDetailResponse>(
    `${API_BASE}/deliveries/${encodeURIComponent(deliveryId)}`,
  );
}

export function listAttempts(
  deliveryId: string,
  params: { limit?: number; cursor?: string | null } = {},
): Promise<AttemptListResponse> {
  return apiFetch<AttemptListResponse>(
    `${API_BASE}/deliveries/${encodeURIComponent(deliveryId)}/attempts${toQueryString(params)}`,
  );
}

export async function getDeliveryPayload(
  deliveryId: string,
): Promise<{ body: ArrayBuffer; contentType: string | null }> {
  return apiFetchRaw(`${API_BASE}/deliveries/${encodeURIComponent(deliveryId)}/payload`);
}

/** A fresh `crypto.randomUUID()` per intentional replay click — the
 * caller (the replay UI) is responsible for reusing the same key across
 * a retry of the same request rather than calling this again
 * (docs/05-API.md "Replay" "Idempotency"; see `ReplayButton`). */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

export function replayDelivery(
  deliveryId: string,
  idempotencyKey: string,
): Promise<ReplayResponse> {
  return apiFetch<ReplayResponse>(
    `${API_BASE}/deliveries/${encodeURIComponent(deliveryId)}/replay`,
    {
      method: 'POST',
      headers: { 'idempotency-key': idempotencyKey },
    },
  );
}
