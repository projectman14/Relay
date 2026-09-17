import { clearApiKey, getApiKey } from '../auth/apiKeyStore';
import { ApiError, type ApiErrorBody } from './types';

/**
 * Thin fetch wrapper over Relay's existing management API
 * (docs/05-API.md). Every call attaches `Authorization: Bearer <key>` —
 * the dashboard's only authentication mechanism, reused as-is (ADR-014).
 * The key is read fresh from `apiKeyStore` on every call rather than
 * captured once, and it is never logged, never put in a query string,
 * and never included in any error object this throws.
 */

export interface UnauthenticatedError {
  kind: 'unauthenticated';
}

async function parseErrorBody(res: Response): Promise<ApiErrorBody['error'] | null> {
  try {
    const body = (await res.json()) as ApiErrorBody;
    return body.error ?? null;
  } catch {
    return null;
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const apiKey = getApiKey();
  const headers = new Headers(init.headers);
  if (apiKey) headers.set('authorization', `Bearer ${apiKey}`);
  if (init.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const res = await fetch(path, { ...init, headers });

  if (!res.ok) {
    const errorBody = await parseErrorBody(res);
    const retryAfterHeader = res.headers.get('retry-after');
    // A 401 means the key is missing/invalid/revoked/expired — drop it so
    // the app falls back to the login screen instead of retrying with a
    // credential the server has already rejected (task section 16).
    if (res.status === 401) clearApiKey();
    throw new ApiError(
      res.status,
      errorBody?.code ?? 'UNKNOWN_ERROR',
      errorBody?.message ?? `request failed with status ${res.status}`,
      errorBody?.requestId,
      retryAfterHeader ? Number(retryAfterHeader) : undefined,
    );
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** For the one endpoint that returns raw bytes, not JSON
 * (`GET /api/v1/deliveries/:id/payload`, docs/05-API.md). */
export async function apiFetchRaw(
  path: string,
): Promise<{ body: ArrayBuffer; contentType: string | null }> {
  const apiKey = getApiKey();
  const headers = new Headers();
  if (apiKey) headers.set('authorization', `Bearer ${apiKey}`);

  const res = await fetch(path, { headers });
  if (!res.ok) {
    const errorBody = await parseErrorBody(res);
    throw new ApiError(
      res.status,
      errorBody?.code ?? 'UNKNOWN_ERROR',
      errorBody?.message ?? `request failed with status ${res.status}`,
      errorBody?.requestId,
    );
  }
  return { body: await res.arrayBuffer(), contentType: res.headers.get('content-type') };
}

export const API_BASE = '/api/v1';
