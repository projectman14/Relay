# Architecture Review Checklist

Before feature implementation, verify:

## Correctness
- [ ] ACK occurs only after PostgreSQL commit.
- [ ] Event and intended deliveries are one transaction.
- [ ] Deduplication has a database constraint.
- [ ] Redis is not authoritative.
- [ ] Lease ownership is durable.
- [ ] Lease expiry is recoverable.
- [ ] Attempt history is distinct from delivery state.
- [ ] Replay creates new delivery state.

## Reliability
- [ ] Redis loss is reconciled.
- [ ] Worker crash is recoverable.
- [ ] Destination timeout is bounded.
- [ ] Retry policy is explicit.
- [ ] Circuit breaker is explicit.
- [ ] Destination isolation exists.

## Security
- [ ] Raw body is available to verifier.
- [ ] Secrets are not logged.
- [ ] Payload size is bounded.
- [ ] Management authorization is project-scoped.
- [ ] SSRF policy is explicit.
- [ ] Redirect policy is explicit.

## Scalability
- [ ] Event history uses keyset pagination.
- [ ] Attempts can be partitioned.
- [ ] Prometheus labels avoid high-cardinality IDs.
- [ ] API and worker can scale independently.

## Operability
- [ ] Request IDs exist.
- [ ] Delivery IDs can be traced through logs.
- [ ] Health/readiness semantics are documented.
- [ ] Failure recovery is testable.
