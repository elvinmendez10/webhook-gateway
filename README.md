# Webhook Gateway

A self-hosted, provider-agnostic webhook gateway. It verifies, durably stores and fans out Resend (and later ElevenLabs) events to authorized apps, so many apps can share one provider webhook endpoint.

- **Spec:** Linear project [Webhook Gateway (P-AIR-47)](https://linear.app/airobotix/project/webhook-gateway-872fa1465a93), v1.0 by Angel Lopez.
- **Execution plan:** [`docs/plans/2026-12-21-feat-resend-webhook-gateway-plan.md`](docs/plans/2026-12-21-feat-resend-webhook-gateway-plan.md)
- **Decisions:** [`docs/decisions/`](docs/decisions/) · **Runbooks:** [`docs/runbooks/`](docs/runbooks/)

## Stack (pinned)

Bun 1.4.5 · TypeScript 7.1.2 · Turborepo 2.11.17 · Effect 4.2.1 · `@effect/platform-bun` 4.2.1 · svix 2.11.2 · standardwebhooks 1.4.2 · oxlint 1.98.0 · oxfmt 0.83.0. Shared versions are pinned once in the root `package.json` workspace catalog.

Hono 5.0.4 and oRPC 1.17.4 (apps/api), Drizzle ORM/Kit 1.0.0-rc.6 with Bun SQL (packages/db).

## Layout

```text
apps/
  api/                  public ingress + private management listeners (WG-006); ingress pipeline WG-013
  worker/               relay, routing, delivery (HTTP transport: WG-026), recovery, retention
  fixtures/             development-only receivers and send scripts
packages/
  contracts/            Effect Schema contracts: branded ids, events, hints, jobs, envelope, errors, ProviderAdapter
  core/                 ports (Effect services), ownership rules (WG-016), retry policy (WG-027), registry, test layers
  config/               typed, validated runtime configuration (WG-003)
  security/             Standard Webhooks signing (WG-026), SecretStore adapters
  queue/                Effect PersistedQueue on Redis / Upstash (WG-020)
  db/                   Drizzle schema, locked migrations, readiness check (WG-007)
  consumer/             receiving SDK (WG-030)
  testing/              signed provider fixtures
  providers/resend/     verify (WG-014), normalize (WG-015), correlation tags, ProviderAdapter
  providers/elevenlabs/ (WG-017/018)
infra/compose.yaml      local PostgreSQL + Redis (WG-002)
```

Dependencies point toward `contracts` and `core`. `core` imports no framework, storage or provider SDK.

## Commands

```sh
bun install --frozen-lockfile
bun run local:up            # Postgres + Redis via OrbStack, then migrations (see docs/runbooks/local-development.md)
bun run check               # format check, lint, typecheck, unit tests
bun run test:integration    # PostgreSQL schema tests + Redis queue contract suite (needs local:up)
bun run dev                 # API listeners + fixture receiver
```
