# Relay — Development Guide

## Prerequisites

- Node.js 22+
- pnpm
- Docker

## Repository conventions

Applications live under `apps/`.

Reusable domain/infrastructure packages live under `packages/`.

Documentation and architectural decisions live under `docs/`.

## Local infrastructure

Use Docker Compose for PostgreSQL and Redis.

## Code style

- TypeScript strict mode;
- explicit types at boundaries;
- Zod for external input validation;
- structured logging;
- no `any` unless justified;
- no hidden global state for correctness.

## Database changes

Every schema change requires:
1. migration;
2. updated schema definition;
3. affected query review;
4. relevant integration tests.

## API changes

Every contract change requires:
1. API documentation update;
2. validation/schema update;
3. integration test;
4. backward compatibility assessment.

## Architecture changes

Material changes require an ADR.

Examples:
- replacing Redis;
- changing delivery semantics;
- changing persistence ordering;
- changing retry model;
- changing authentication model.

## Pull request checklist

- [ ] Tests added/updated.
- [ ] Docs updated.
- [ ] Security implications reviewed.
- [ ] Migration included if schema changed.
- [ ] No secrets/logging regressions.
- [ ] Performance impact considered.
- [ ] Architecture invariants remain true.
