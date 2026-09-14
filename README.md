# Relay

Self-hosted webhook gateway: ingest, durably persist, and reliably deliver
provider webhooks to configured HTTP destinations.

See [`docs/00-SYSTEM-OVERVIEW.md`](docs/00-SYSTEM-OVERVIEW.md) for the
one-page mental model, and [`docs/12-DEVELOPMENT.md`](docs/12-DEVELOPMENT.md)
for local setup.

```bash
pnpm install
cp .env.example .env
docker compose up -d
pnpm dev
```

Project instructions, invariants, and architecture boundaries live in
[`CLAUDE.md`](CLAUDE.md). Full documentation is indexed under
[`docs/`](docs/).
