# Webhook Gateway

A self-hosted, provider-agnostic webhook gateway. It verifies, durably stores and fans out Resend, ElevenLabs and GitHub events to authorized apps, so many apps can share one provider webhook endpoint.

**Current status and demo steps:** [`docs/DELIVERY.md`](docs/DELIVERY.md).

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
  dashboard/            read-only operations dashboard on 127.0.0.1:3002 (WG-041)
  fixtures/             development-only receivers, send scripts, example consumer (WG-030)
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
  providers/elevenlabs/ signature verification, call events and encrypted deliveries (WG-017/018)
  providers/github/     X-Hub-Signature-256 verification, repository/organization/installation ownership (WG-042)
infra/compose.yaml      local PostgreSQL + Redis (WG-002)
```

Dependencies point toward `contracts` and `core`. `core` imports no framework, storage or provider SDK.

## ElevenLabs Agents

Point the [post-call webhook](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks) at `POST /hooks/elevenlabs/<sourcePublicId>`. Configure the source with its webhook signing secret and bind the provider account’s agent or conversation ID to the owning app. Conflicting or absent bindings quarantine the event. Wildcard subscriptions alone grant no access.

The gateway verifies `ElevenLabs-Signature` over the original bytes within a 30-minute window. The source, event type and conversation ID identify each event. Audio, transcription and initiation failure therefore have separate identities. Changed bytes under an existing identity are recorded as a conflict.

`ELEVENLABS_MAX_BODY_BYTES` defaults to 64 MiB, including base64 overhead. Match proxy limits to the configured cap. The API and workers need access to the same durable payload directory and encryption keys. Each authorized delivery uses an encrypted file, including for retries and replay. Dedicate one payload directory per database. Every six hours the worker removes files older than 24 hours only after checking event, conflict and delivery references.

## Commands

```sh
bun install --frozen-lockfile
bun run local:up            # Postgres + Redis via OrbStack, then migrations (see docs/runbooks/local-development.md)
bun run check               # format check, lint, typecheck, unit tests
bun run test:integration    # PostgreSQL schema tests + Redis queue contract suite (needs local:up)
bun run dev                 # API listeners + fixture receiver
bun run gw:dashboard        # operations dashboard at http://127.0.0.1:3002 (needs the API running)
```

## Release and migration

- [Deploy on Vercel](docs/runbooks/deploy-vercel.md) with Supabase and Upstash (current production).
- [Deploy everything on one VM](docs/runbooks/deploy-single-host.md) (Oracle Cloud Always Free), or [deploy the API and worker](docs/runbooks/self-hosting.md) with separate runtime credentials.
- [Verify signed sandbox traffic](docs/runbooks/provider-onboarding.md) before changing provider endpoints.
- [Register an app, move a pilot and roll back](docs/runbooks/provider-cutover.md) using the existing shared sources.
- [Review measured local results](docs/runbooks/release-evidence.md) or run `bun run release:check` with Docker Compose and OpenSSL. The rehearsal creates and removes a dedicated stack.

The ElevenLabs adapter also recognizes [voice lifecycle events](https://elevenlabs.io/docs/eleven-api/resources/webhooks) for removal notices, withdrawals and immediate removals. Each requires an explicit voice binding. Event identity includes the type, voice ID and provider timestamp so later notices remain independent.
