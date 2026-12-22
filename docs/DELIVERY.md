# Webhook Gateway: delivery status

Status as of 2026-12-22. Spec: Linear project P-AIR-47 (v1.0, Angel Lopez). Repository: `elvinmendez10/webhook-gateway`.

## The problem it solves

Resend Pro allows **5 webhook endpoints**, and all 5 are already used. Without the gateway, every new project needs its own endpoint.

The gateway receives each provider's events on **one endpoint per provider account**, works out which app owns each event, and delivers it only to that app. Adding a project means registering it in the gateway; Resend needs no new endpoint.

## What is delivered

| Area       | Delivered                                                                                                                                                                                                                                                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ingress    | One public URL per provider source. Signatures are verified on the raw bytes: Resend (Svix), ElevenLabs (HMAC plus the official SDK), GitHub (`X-Hub-Signature-256`). Payloads are stored encrypted, and each event is accepted exactly once. Answers 503 when storage is down, so the provider retries.                      |
| Routing    | An event goes only to its owner. Ownership comes from a gateway correlation tag (`gw_ct`), an email sent through the gateway, or an explicit binding: ElevenLabs agent, voice, run, generation or workspace; GitHub repository, organization or installation. Unknown or conflicting owners are quarantined, never broadcast. |
| Delivery   | Standard Webhooks signatures with a separate secret per subscription. Retries after 15 s, 1 m, 5 m, 30 m and 2 h, up to 24 h, then dead-letter. Per-destination concurrency (3), rate (5/s) and circuit breaker.                                                                                                              |
| Durability | PostgreSQL is the source of truth, with an outbox and the Redis queue. Work survives crashes, Redis loss and TLS disconnects.                                                                                                                                                                                                 |
| Operations | Replay, cancel, emergency revoke and reprocess, each with an audit log. Containers, migrations and runbooks. A **read-only dashboard**.                                                                                                                                                                                       |
| App SDK    | `packages/consumer`: signature verification, typed handlers, and deduplication in the app's own database.                                                                                                                                                                                                                     |
| Sending    | `POST /v1/resend/emails`: apps send through the gateway, which links the email to the app, with Resend's idempotency.                                                                                                                                                                                                         |

**Evidence:**

- About 260 automated tests plus a release rehearsal; the WG-037 failure scenarios are 16 of 16.
- A local burst reached 3,481 req/s with p95 acknowledgement at 8 ms.
- Live sandbox: real Resend webhooks went through the gateway to a separate test app.

## Demo (local sandbox, about 5 minutes)

**Prerequisites:** the stack running from `docs/runbooks/provider-onboarding.md` (API sandbox, worker, receiver and tunnels).

1. **Dashboard:** run `bun run gw:dashboard`, then open http://127.0.0.1:3002.
   - **Projects:** each connected app with its subscriptions, destinations (breaker, limits), ownership bindings and delivery health.
   - **Sources:** one row per provider endpoint, with event and quarantine counts.
   - **Events / Deliveries:** filter by state, then open a delivery to see each attempt.
2. **Send an email as an app:** `POST /v1/resend/emails` with the app's key (`.local/pilot-app-key`). Resend's `email.sent` and `email.delivered` reach the gateway, are routed to that app, and are delivered and processed. The dashboard shows each step.
3. **Security checks:** unsigned or forged requests get 401, and events with an unknown owner are quarantined. Both show in the dashboard as rejected or quarantined.

## Linear status (Elvin's issues)

| Issue                        | Status      | Notes                                                                                                                                                          |
| ---------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WG-013 to 016, WG-020 to 030 | Done        | Ingress, Resend, sending, queue, routing, recovery, delivery, retries, rate limits, replay, SDK                                                                |
| WG-017, WG-018               | Done        | ElevenLabs signatures, events and audio                                                                                                                        |
| WG-019                       | In Progress | Resend verified live; retry rules and alerts documented. ElevenLabs route verified; still needs one real test call, with webhook retries enabled in ElevenLabs |
| WG-037                       | In Progress | All 16 scenarios have evidence; needs a sustained load run on the target host                                                                                  |
| WG-038                       | In Progress | Local deployment proven; idle Redis cost measured (about 2.2M commands/month). Needs the production host, Upstash and backups                                  |
| WG-040                       | In Progress | Sandbox pilot works; needs the first real app and a cutover window                                                                                             |
| WG-042                       | Done        | Voice lifecycle, Flows, Reception and GitHub adapters; Stripe and SFTP are optional extras                                                                     |
| WG-043                       | Backlog     | Post-MVP scaling                                                                                                                                               |

## Decisions for Angel

1. **App API on the public listener:** apps on external platforms can't reach the private network (decision 0001).
2. **Rate limiter in PostgreSQL instead of Redis:** atomic with the claim and no extra Upstash cost (decision 0002). The spec's Upstash command-count test therefore doesn't apply.
3. **Next steps to schedule:**
   - the production host;
   - the first app to cut over;
   - an ElevenLabs test call;
   - removing the Resend endpoints after cutover.
