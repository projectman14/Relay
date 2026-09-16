import { API_BASE, apiFetch } from './client';
import type {
  ApiKeyCreated,
  ApiKeyListResponse,
  ApiKeyRevokeResponse,
  ApiKeyRotateResponse,
} from './types';

export function listApiKeys(params: { limit?: number; cursor?: string | null } = {}) {
  const search = new URLSearchParams();
  if (params.limit) search.set('limit', String(params.limit));
  if (params.cursor) search.set('cursor', params.cursor);
  const qs = search.toString();
  return apiFetch<ApiKeyListResponse>(`${API_BASE}/api-keys${qs ? `?${qs}` : ''}`);
}

export function createApiKey(input: { name: string; expiresAt?: string }): Promise<ApiKeyCreated> {
  return apiFetch<ApiKeyCreated>(`${API_BASE}/api-keys`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function revokeApiKey(apiKeyId: string): Promise<ApiKeyRevokeResponse> {
  return apiFetch<ApiKeyRevokeResponse>(
    `${API_BASE}/api-keys/${encodeURIComponent(apiKeyId)}/revoke`,
    { method: 'POST' },
  );
}

export function rotateApiKey(apiKeyId: string): Promise<ApiKeyRotateResponse> {
  return apiFetch<ApiKeyRotateResponse>(
    `${API_BASE}/api-keys/${encodeURIComponent(apiKeyId)}/rotate`,
    { method: 'POST' },
  );
}
