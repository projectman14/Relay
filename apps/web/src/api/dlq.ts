import { API_BASE, apiFetch } from './client';
import type { DlqListResponse } from './types';

export interface ListDlqParams {
  limit?: number;
  cursor?: string | null;
  destinationId?: string;
  sourceId?: string;
  createdAfter?: string;
  createdBefore?: string;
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

export function listDlq(params: ListDlqParams): Promise<DlqListResponse> {
  return apiFetch<DlqListResponse>(`${API_BASE}/dlq${toQueryString(params)}`);
}
