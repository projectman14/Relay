# Relay — Security Design

## Threat model

Relay sits between external providers and internal/customer endpoints. Its
primary trust boundaries are:

```text
Internet provider
      |
      v
  Ingest API
      |
      +---- PostgreSQL
      |
      +---- Redis
      |
      v
Outbound worker ----> customer destination
```

## Inbound threats

### Forged webhook
Mitigation:
- provider signature verification;
- raw-body verification;
- source credentials;
- rate limiting.

### Replay of a valid webhook
Mitigation:
- provider timestamp tolerance where supported;
- provider event/delivery ID deduplication.

### Oversized payload
Mitigation:
- bounded request body;
- reject while reading;
- configurable maximum.

### Malicious headers
Mitigation:
- normalize/validate header representation;
- redact sensitive headers from inspection/logging.

## Secret management

Signing secrets/API credentials are sensitive.

Preferred persisted representation:
- ciphertext;
- encryption key supplied outside the database;
- decrypt only when required.

Never include plaintext secrets in:
- logs;
- error messages;
- metrics labels;
- URLs;
- WebSocket payloads.

## SSRF

This section applies to hosted/multi-tenant deployments, where destination
URLs may be configured by a less-trusted party. The self-hosted MVP treats
the operator holding management API credentials as trusted to configure
legitimate destination URLs, and does not require default SSRF blocking
(URL well-formedness validation is still recommended). If a self-hosted
deployment exposes destination configuration to untrusted users, it should
adopt the same policy below.

Hosted Relay must treat destination URLs as attacker-controlled input.

Reject destinations resolving to:
- loopback;
- RFC1918/private ranges;
- link-local;
- reserved/special IPv4/IPv6 ranges;
- cloud metadata endpoints.

Protect against DNS rebinding by validating the actual connection address, not
only the initial DNS result.

Redirects:
- disable by default initially, or
- validate every redirect target before following.

## Outbound request safety

- bounded connect/request/overall timeouts;
- bounded response body capture;
- controlled redirect policy;
- controlled DNS resolution;
- egress policy at infrastructure level for hosted deployments.

## Outbound signing

Relay signs outbound delivery payloads to destinations using the
destination's `signing_secret_ciphertext` (see `03-DATA-MODEL.md`), mirroring
the inbound verification model in reverse: the destination application
verifies the signature to confirm the request came from Relay. Header name
and signing algorithm are an open implementation decision, not yet specified.

## Authentication

Management API keys (ADR-010, ADR-011):
- high entropy — 256 bits of CSPRNG randomness (`node:crypto`), never
  `Math.random`, a UUID alone, or anything timestamp-derived;
- stored hashed (`sha256`), never persisted in plaintext;
- shown only at creation/rotation time — Relay cannot recover or
  redisplay a plaintext key afterward;
- scoped where authorization requires it (see Authorization below).

A missing, malformed, unrecognized, revoked, or expired credential all
produce the identical `401` — the response never reveals which case
occurred.

### Authentication rate limiting (ADR-011)

Requests are rate limited on two independent Redis-coordinated token-bucket
dimensions, checked before any hashing or database work:
- source IP (bounds raw volume from one origin);
- the credential's non-secret prefix, when parseable (bounds a
  distributed brute-force against one specific key identity across many
  IPs).

Neither dimension is the raw key or its hash. Client IP is only trusted
from a forwarded header when the deployment explicitly enables
`TRUST_PROXY` behind its own reverse proxy — never by default, since an
untrusted forwarded header lets a caller spoof its rate-limit identity.

This check fails **open** if Redis is unavailable (unlike destination
admission's fail-closed policy, ADR-009) — it is abuse-prevention
defense-in-depth, not a correctness invariant, and failing closed would
lock operators out of the management API during the exact kind of
incident where they need it. See ADR-011 for the full rationale.

## Authorization

Every management resource access must be scoped to the authenticated project.
Never accept an object ID as proof of ownership.

Any authenticated key may create, list, revoke, or rotate any other key
belonging to the same project, including itself — there is no
role/admin separation (ADR-011). A compromised key can therefore mint
further credentials for its own project; this is a documented limitation,
not an oversight, since roles/RBAC are an explicit non-goal absent a
concrete requirement.

## Data exposure

Inspection APIs should redact configured sensitive headers and avoid exposing
secrets. Response bodies are truncated.

## Logging

Default logs contain:
- request ID;
- route;
- status;
- latency;
- event/delivery IDs where safe;
- error classification.

Default logs do not contain:
- raw payload;
- signing secret;
- API key (plaintext or hash);
- Authorization;
- Cookie.

API key lifecycle actions (create/revoke/rotate) are structured audit
logs: action, outcome, subject key id, project id, and the acting key id
— never the plaintext secret or hash (ADR-011).

## Security assumptions

Self-hosted operators are responsible for:
- network perimeter;
- database access;
- Redis access;
- TLS termination;
- infrastructure egress controls.

Hosted Relay additionally owns:
- SSRF defenses;
- tenant isolation;
- quotas;
- egress restrictions.
