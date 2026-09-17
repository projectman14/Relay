/**
 * @relay/db — PostgreSQL schema, migrations, transactions, and queries.
 *
 * The schema (projects, sources, destinations, events, deliveries,
 * attempts — docs/03-DATA-MODEL.md), connection/migration tooling, and the
 * ingestion persistence queries are implemented. This package stays
 * infrastructure — no business rules (dedup-key selection, signature
 * verification, initial delivery state, etc. live in packages/core and
 * apps/api). See CLAUDE.md "Architecture boundaries".
 */

export { closeDb, createDb, pingDb } from './client.js';
export type { RelayDb, RelayDbConfig, RelayDbHandle } from './client.js';
export * as schema from './schema.js';

export type {
  FindSchedulableDeliveriesInput,
  SchedulableDelivery,
  SchedulableDeliveryCursor,
} from './queries/deliveries.js';
export { findDeliveryStatuses, findSchedulableDeliveries } from './queries/deliveries.js';

export type {
  CreateDestinationInput,
  CreateDestinationResult,
  DestinationRow,
  ListDestinationsInput,
  UpdateDestinationInput,
  UpdateDestinationResult,
} from './queries/destinations.js';
export {
  createDestination,
  disableDestination,
  findDestinationForProject,
  listActiveDestinationsForSource,
  listDestinationsForProject,
  updateDestination,
  updateDestinationCircuitState,
} from './queries/destinations.js';

export type {
  DeliveryInsertRow,
  EventRow,
  IngestEventResult,
  NewDeliveryInput,
  NewEventInput,
} from './queries/ingest.js';
export { ingestEvent } from './queries/ingest.js';

export type { EventDeliverySummary, EventDetail, ListEventsInput } from './queries/events.js';
export { findEventForProject, getEventPayload, listEventsForProject } from './queries/events.js';

export type {
  BootstrapFirstProjectAndKeyInput,
  BootstrapFirstProjectAndKeyResult,
  ProjectRow,
} from './queries/projects.js';
export { bootstrapFirstProjectAndKey, hasAnyProject } from './queries/projects.js';

export type {
  CreateSourceInput,
  ListSourcesInput,
  SourceRow,
  UpdateSourceInput,
} from './queries/sources.js';
export {
  createSource,
  expireSource,
  findSourceById,
  findSourceForProject,
  isSourceExpired,
  listSourcesForProject,
  updateSource,
} from './queries/sources.js';

export type {
  ClaimPendingDeliveryInput,
  DeliveryRow,
  RecoverExpiredLeasesInput,
  ReleaseDeliveryLeaseInput,
  RenewDeliveryLeaseInput,
} from './queries/leases.js';
export {
  claimPendingDelivery,
  recoverExpiredLeases,
  releaseDeliveryLease,
  renewDeliveryLease,
} from './queries/leases.js';

export type {
  AttemptRow,
  DeliveryExecutionContext,
  RecordAttemptOutcomeInput,
  RecordAttemptOutcomeResult,
} from './queries/execution.js';
export { loadDeliveryExecutionContext, recordAttemptOutcome } from './queries/execution.js';

export type {
  ApiKeyRow,
  CreateApiKeyInput,
  ListApiKeysInput,
  RotateApiKeyInput,
  RotateApiKeyResult,
} from './queries/auth.js';
export {
  createApiKey,
  findActiveApiKeyByHash,
  findApiKeyForProject,
  listApiKeysForProject,
  revokeApiKey,
  rotateApiKey,
  touchApiKeyLastUsed,
} from './queries/auth.js';

export type {
  ReplayDeliveryInput,
  ReplayDeliveryResult,
  ReplayEligibility,
} from './queries/replay.js';
export { replayDelivery } from './queries/replay.js';

export type {
  DlqCursor,
  DlqEntry,
  DeliveryDetail,
  ListAttemptsInput,
  ListDeliveriesInput,
  ListDlqInput,
} from './queries/inspection.js';
export {
  findDeliveryForProject,
  getDeliveryEventPayload,
  listAttemptsForDelivery,
  listDeliveriesForProject,
  listDlqEntries,
} from './queries/inspection.js';
