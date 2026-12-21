# Webhook Gateway — Elvin's execution plan

Status: **Draft, awaiting approval** · Date: 2026-12-21 · Assignee: Elvin Mendez
Source of truth: Linear project **P-AIR-47 "Webhook Gateway"** (spec v1.0 by Angel Lopez)
https://linear.app/airobotix/project/webhook-gateway-872fa1465a93

> An earlier draft of this file proposed Convex. That is **superseded**. The Linear spec's
> required stack (Bun · Hono · oRPC · Effect v4 · Drizzle RC + PostgreSQL · Effect PersistedQueue on
> Redis/Upstash · Turborepo · Svix/Standard Webhooks) wins. Architecture, schema, API and
> migration are defined there. This file covers only how I'll execute my share and what to ask Angel.

---

## 1. Spec summary (what's already decided)

- **Flow:** Hono public ingress → provider-specific verify → **one PG transaction** (dedupe + payload + outbox) → `200` after commit → outbox relay → Redis PersistedQueue → Effect routing/delivery workers → apps. Recovery sweep re-feeds Redis from PG.
- **Invariants:**
  - PG is authoritative.
  - No transaction is held open across HTTP or Redis calls.
  - Verify before trusting any routing data.
  - Ownership authorization is separate from subscription filters.
  - At-least-once delivery, so consumers must be idempotent.
  - Unknown or unowned events go to quarantine, with no fan-out.
- **Providers:** Resend (all signed events captured; routing for email lifecycle, inbound and explicit grants) and ElevenLabs Agents (post-call transcription, audio, call-initiation failure).
- **Ownership for Resend email events:** a registered `email_id` from a **send intent** (WG-016), plus server-issued correlation tags. Caller-chosen tags never grant access.
- **Phases:**

  | Phase | Tasks      | Area               |
  | ----- | ---------- | ------------------ |
  | A     | WG-001–006 | Foundation         |
  | B     | WG-007–012 | Data, access       |
  | C     | WG-013–019 | Ingress            |
  | D     | WG-020–024 | Queue              |
  | E     | WG-025–030 | Delivery, SDK      |
  | F     | WG-031–034 | Management         |
  | G     | WG-035–040 | Hardening, cutover |
  | H     | WG-041–043 | Optional           |

---

## 2. Ownership split

> **Update 2026-12-21:** Creycel and I each build **the same project separately**. Creycel's Linear tasks are not blockers for my implementation; my implementation includes its own foundation (A/B). The table below only reflects Linear assignment.

| Linear assignee | Tasks                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Creycel**     | A (001–006), B (007–012), F (031–034), WG-035 harden, WG-036 test suite, WG-039 backup/DR, WG-041 dashboard                                              |
| **Elvin**       | **C:** 013, 014, 015, 016, 017, 018, 019 · **D:** 020, 021, 022, 023, 024 · **E:** 025, 026, 027, 028, 029, 030 · **G:** 037, 038, 040 · **H:** 042, 043 |

**Status (2026-12-21):**

- **WG-020 spike** passes on local Redis and Upstash.
- **Dependency-free parts** of WG-014, 015, 016, 026 and 027 are done in `spikes/` (102 tests).
- **Next for my implementation:** build the foundation myself (monorepo, compose, config, contracts, Drizzle schema) and port the spikes in.

---

## 3. Dependency-ordered path for my tasks

```mermaid
flowchart LR
  subgraph Creycel["Creycel (A/B)"]
    A2[WG-002 compose] & A5[WG-005 contracts] & A6[WG-006 listeners]
    B8[WG-008 sources] & B9[WG-009 accept/dedupe] & B10[WG-010 payloads] & B11[WG-011 ownership] & B12[WG-012 subscriptions]
  end
  A2 & A5 --> W20[WG-020 queue gate]
  A6 & B8 & B9 & B10 --> W13[WG-013 ingress pipeline]
  W13 --> W14[WG-014 Resend verify] --> W15[WG-015 Resend normalize] --> W16[WG-016 send intents]
  W13 --> W17[WG-017 EL verify] --> W18[WG-018 EL normalize]
  B11 --> W16 & W18
  W14 & W15 & W16 & W17 & W18 --> W19[WG-019 real endpoints]
  W20 & B9 --> W21[WG-021 outbox relay] --> W22[WG-022 routing worker] --> W23[WG-023 recovery sweep] --> W24[WG-024 shutdown]
  B11 & B12 --> W22
  W24 --> W25[WG-025 delivery FSM] --> W26[WG-026 SW signing] --> W27[WG-027 retry/DLQ] --> W28[WG-028 isolation] & W29[WG-029 replay]
  W26 --> W30[WG-030 consumer SDK]
  W27 --> W37[WG-037 fault/capacity] --> W38[WG-038 packaging] --> W40[WG-040 cutover]
  W19 --> W40
```

### Proposed order of work

1. **Now, while A/B are in progress:** groundwork that only needs code and fixtures, built against Creycel's contracts as they land.
   - **WG-020 spike** in isolation (scratch Bun project + local Redis). This is a **gate for all of phase D**, so it carries the highest risk and should go first. It needs an isolated Upstash database for the second half.
   - Pure modules with unit tests (no DB or HTTP needed):
     - WG-014 header checks + Svix verify + signed fixtures (fixed test clock).
     - WG-015 Effect Schemas for the Resend event catalog.
     - WG-026 Standard Webhooks signer.
     - WG-027 pure retry policy.
2. **After WG-006/008–010:** WG-013 ingress pipeline, then wire in WG-014/015. Then WG-017/018 (ElevenLabs).
3. **After WG-009 + WG-020:** WG-021 → 022 → 023 → 024.
4. Then WG-025 → 026 → 027 → 028/029/030.
5. Then WG-016 (needs WG-011), WG-019 (real endpoints and tunnel).
6. Then G: WG-037 → 038 → 040 cutover.

I'll open one PR per WG task on `feat/air-XXXX-<slug>` branches, with Angel reviewing (CODEOWNERS). I'll follow the agt-engine tooling conventions (oxlint/oxfmt, Bun, hooks) unless WG-001 sets different ones.

---

## 4. Verified Resend facts relevant to my tasks (docs checked 2026-12-21)

| Fact                                                                                                                                                                      | Affects                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Endpoint caps: Free 1 · **Pro 5** · Scale 10                                                                                                                              | Motivation; WG-040 target is endpoint count reduction       |
| Svix headers `svix-id`, `svix-timestamp`, `svix-signature` (`v1,<b64>`, can hold several space-separated sigs during rotation); secret `whsec_…`; verify the **raw body** | WG-013/014                                                  |
| Retries: immediately, 5s, 5m, 30m, 2h, 5h, 10h, 10h. Persistently failing endpoints are **auto-disabled**. Retries keep the same `svix-id`                                | WG-013 (503 only for transient failures), WG-014 dedupe key |
| Dashboard can replay failed **and** succeeded messages                                                                                                                    | WG-014 dedupe must absorb replays                           |
| Webhook `tags` arrive as an **object** `Record<string,string>`; sent as `[{name,value}]`; ASCII letters, digits, `_`, `-`; max 75 per email                               | WG-015/016 correlation tag format                           |
| `email.received` has **no tags**; route by `to[]` / `received_for[]` alias                                                                                                | WG-015 inbound aliases                                      |
| Catalog: `email.*` (11), `domain.*`, `contact.*` (incl. `contact.topics.updated`), `suppression.*`, `topic.*`, `inbox.*` (14, all carry `inbox_id` + `source`)            | WG-015 schema registry                                      |
| Mgmt API `POST/GET/PATCH/DELETE /webhooks`; create returns `signing_secret`                                                                                               | WG-019, WG-040                                              |

### Facts from our own code

- **agt-engine** consumes Resend via `@convex-dev/resend`. Its `handleResendEventWebhook` verifies with `svix` against `RESEND_WEBHOOK_SECRET` and expects the **raw Resend payload**.
- **Every Resend webhook today receives all of the team's events** (filtered only by event type), so each app currently sees the other apps' events.

---

## 5. Questions for Angel (before or while starting)

1. **Legacy consumers at cutover (WG-040).**
   - WG-026 sends a gateway envelope signed per Standard Webhooks. Existing apps like agt-engine (`@convex-dev/resend`) expect the raw Resend body with Svix headers.
   - Standard Webhooks headers are Svix-compatible, so the signature part already works. A per-subscription **"provider passthrough" body mode** would let legacy apps cut over with only a secret change and no code change.
   - Should we add that mode, or migrate each app to `packages/consumer`?
2. **Ownership of existing apps' emails (WG-016 vs. cutover).** Apps that don't send through the gateway's intent wrapper have no bound `email_id`. Is a sender-domain / API-key-scoped mapping acceptable as a trusted ownership source (WG-011) for them, or must every app adopt send intents before cutover?
3. **Upstash access** for WG-020: who provisions the isolated test database and credentials?
4. **Hosting target** for WG-038 (the spec leaves PostgreSQL deployment open): VPS, Fly, Railway, or something else?
5. **Inventory:** which apps own the 5 current Resend webhooks? Are any ElevenLabs webhooks also at their limit? (This affects the WG-040 pilot choice.)

---

## 6. Next step after approval

Start **WG-020 (AIR-1841)**: an isolated spike proving Effect v4 PersistedQueue + `layerStoreRedis` on Bun against local Redis.

- Contract tests: offer, take, retry, crash/lock recovery, competing workers, repeated IDs.
- A Redis command inventory, plus idle polling cost measurement.

The Upstash half waits for credentials. If none are available, the result is recorded as "unverified", as the issue allows.
