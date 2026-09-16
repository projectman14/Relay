/**
 * Shapes mirroring docs/05-API.md exactly — this file has no logic, only
 * types, so the rest of the dashboard can trust the wire contract
 * without re-deriving it from route handlers scattered across
 * `apps/api`.
 */

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type DeliveryStatus = 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'dead' | 'paused';

/** The shared summary shape both `GET /api/v1/deliveries` and
 * `GET /api/v1/dlq` return per entry (ADR-014). */
export interface DeliverySummary {
  deliveryId: string;
  eventId: string;
  sourceId: string;
  destinationId: string;
  destinationName: string;
  destinationUrl: string;
  status: DeliveryStatus;
  attemptCount: number;
  createdAt: string;
  completedAt: string | null;
  nextAttemptAt?: string | null;
  replayedFrom: string | null;
  lastAttempt: {
    attemptNumber: number;
    startedAt: string;
    statusCode: number | null;
    error: string | null;
  } | null;
}

export interface DeliveryListResponse {
  deliveries: DeliverySummary[];
  nextCursor: string | null;
}

export interface DlqListResponse {
  entries: DeliverySummary[];
  nextCursor: string | null;
}

export interface DeliveryDetail {
  id: string;
  eventId: string;
  destinationId: string;
  status: DeliveryStatus;
  attemptCount: number;
  nextAttemptAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  createdAt: string;
  completedAt: string | null;
  replayedFrom: string | null;
}

export interface EventDetail {
  id: string;
  receivedAt: string;
  method: string;
  contentType: string | null;
  bodySize: number;
  signatureValid: boolean | null;
  headers: Record<string, unknown>;
}

export interface DestinationDetail {
  id: string;
  name: string;
  type: string;
  url: string;
  maxConcurrency: number;
  rateLimitRps: number | null;
  circuitState: string;
  disabledAt: string | null;
}

export interface DeliveryDetailResponse {
  delivery: DeliveryDetail;
  event: EventDetail;
  destination: DestinationDetail;
}

export interface Attempt {
  id: string;
  attemptNumber: number;
  startedAt: string;
  durationMs: number | null;
  statusCode: number | null;
  responseHeaders: Record<string, unknown> | null;
  responseBody: string | null; // base64
  responseBodyTruncated: boolean;
  error: string | null;
}

export interface AttemptListResponse {
  attempts: Attempt[];
  nextCursor: string | null;
}

export interface ReplayResponse {
  originalDeliveryId: string;
  replayDeliveryId: string;
  status: DeliveryStatus;
  idempotent: boolean;
}

export type ApiKeyStatus = 'active' | 'revoked' | 'expired';

export interface ApiKeySummary {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  rotatedTo: string | null;
  status: ApiKeyStatus;
}

export interface ApiKeyListResponse {
  keys: ApiKeySummary[];
  nextCursor: string | null;
}

/** Only ever present in the direct response of create/rotate — the
 * dashboard must never try to fetch this again afterward. */
export interface ApiKeyCreated {
  id: string;
  name: string;
  key: string;
  keyPrefix: string;
  expiresAt: string | null;
  createdAt: string;
}

export interface ApiKeyRevokeResponse {
  id: string;
  status: ApiKeyStatus;
  revokedAt: string | null;
}

export interface ApiKeyRotateResponse {
  oldApiKeyId: string;
  oldKeyStatus: ApiKeyStatus;
  newKey: ApiKeyCreated;
}

/** docs/05-API.md "WebSocket" "Event schema" (ADR-012/013). */
export type DeliveryEventType =
  | 'delivery.pending'
  | 'delivery.in_flight'
  | 'delivery.succeeded'
  | 'delivery.failed'
  | 'delivery.dead'
  | 'delivery.replayed';

export interface DeliveryEventData {
  id: string;
  eventId: string;
  sourceId: string;
  destinationId: string;
  status: Exclude<DeliveryStatus, 'paused'>;
  attemptCount: number;
  replayedFrom?: string;
}

export interface DeliveryWsEvent {
  version: 1;
  type: DeliveryEventType;
  timestamp: string;
  data: DeliveryEventData;
}
