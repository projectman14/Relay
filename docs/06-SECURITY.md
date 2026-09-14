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

Management API keys should be:
- high entropy;
- stored hashed when possible;
- shown only at creation time;
- scoped where authorization requires it.

## Authorization

Every management resource access must be scoped to the authenticated project.
Never accept an object ID as proof of ownership.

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
- API key;
- Authorization;
- Cookie.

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
