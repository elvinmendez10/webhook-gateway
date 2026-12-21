# Webhook Gateway

A self-hosted, provider-agnostic webhook gateway. It verifies, durably stores and fans out Resend (and later ElevenLabs) events to authorized apps, so many apps can share one provider webhook endpoint.

- **Spec:** Linear project [Webhook Gateway (P-AIR-47)](https://linear.app/airobotix/project/webhook-gateway-872fa1465a93), v1.0 by Angel Lopez. Required stack: Bun, Hono, oRPC, Effect v4, Drizzle + PostgreSQL, Effect PersistedQueue on Redis (Upstash in production), Turborepo.
- **Execution plan:** [`docs/plans/2026-12-21-feat-resend-webhook-gateway-plan.md`](docs/plans/2026-12-21-feat-resend-webhook-gateway-plan.md)
- **Decisions:** [`docs/decisions/`](docs/decisions/)

## Current state

The monorepo layout from the spec (`apps/`, `packages/`, `infra/`) is not built yet. Work so far lives in standalone spikes that will be ported into it:

| Spike | Covers | Tests |
|---|---|---|
| [`spikes/wg-020-persisted-queue`](spikes/wg-020-persisted-queue) | WG-020: Effect PersistedQueue + Redis on Bun, proven on local Redis and Upstash ([FINDINGS](spikes/wg-020-persisted-queue/FINDINGS.md)) | 11 contract tests (needs Redis) |
| [`spikes/wg-early-modules`](spikes/wg-early-modules) | WG-014 Resend verify, WG-015 normalize, WG-016 ownership, WG-026 signing/transport, WG-027 retry policy | 102 tests (no services) |

```sh
cd spikes/wg-early-modules && bun install && bun test
cd spikes/wg-020-persisted-queue && bun install && bun run redis:up && bun test
```
