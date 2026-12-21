# Early modules: WG-014, WG-015, WG-016, WG-026, WG-027

These are the pieces of five Webhook Gateway tasks that need no database, queue or monorepo. They were built before WG-001 to WG-005 so they can be dropped into the spec's package layout once it exists.

```sh
bun install
bun run typecheck
bun test            # 102 tests, about 1s, no external services
```

Pinned: Bun 1.4.5 · effect 4.2.1 · svix 2.11.2 · standardwebhooks 1.4.2 · TypeScript 7.1.2.

## What's here and where it moves

| File | Task | Target in monorepo | Status |
|---|---|---|---|
| `src/providers/resend/verify.ts` | WG-014 [AIR-1851](https://linear.app/airobotix/issue/AIR-1851) | `packages/providers/resend/verify.ts` | Done: all acceptance criteria tested. Needs wrapping in the WG-005 adapter contract and wiring into the WG-013 pipeline |
| `src/providers/resend/normalize.ts` | WG-015 [AIR-1854](https://linear.app/airobotix/issue/AIR-1854) | `packages/providers/resend` + `packages/contracts` | Done: full documented catalog (37 types), `com.resend.<type>`, ownership hints per family, quarantine with field paths only (never values) |
| `src/providers/resend/ownership.ts` | WG-016 [AIR-1857](https://linear.app/airobotix/issue/AIR-1857) | `packages/core` + `packages/providers/resend` | Done (rules): send intents, HMAC correlation tokens (`gw_ct` tag), trusted binding, resolution (token → binding → pending), inbound aliases. Persistence goes through the `OwnershipStore` interface, which WG-011 implements |
| `src/testing/resend-fixtures.ts`, `src/testing/memory-ownership-store.ts` | WG-014/016 | `packages/testing` | Synthetic signed fixtures (fixed clock) and an in-memory store that mirrors WG-011's unique constraints |
| `src/security/standard-webhooks.ts` | WG-026 [AIR-1860](https://linear.app/airobotix/issue/AIR-1860) | `packages/security` | Done: per-subscription `whsec_` secrets, fresh timestamp per attempt, bounded rotation overlap (2 secrets) |
| `src/delivery/envelope.ts` | WG-026 | `packages/core` + `packages/contracts` | Done: deterministic CloudEvents 1.0 body (fixed attribute order, sorted data keys) |
| `src/delivery/transport.ts` | WG-026 | `apps/worker` delivery adapter | Done: HTTPS-only, no URL credentials, no redirects, 10s bound, 4 KiB bounded read, nothing from the response body or headers retained, abort on interruption |
| `src/delivery/retry-policy.ts` | WG-027 [AIR-1862](https://linear.app/airobotix/issue/AIR-1862) | `packages/core` | Done (pure part): status table, schedule 0/15s/1m/5m/30m/2h, ±10% jitter, Retry-After (seconds or HTTP-date, capped at 2h), 24h max age |

How apps are identified is recorded in [`docs/decisions/0001-resend-email-ownership.md`](../../docs/decisions/0001-resend-email-ownership.md): a gateway-issued correlation ID in a Resend tag.

## Acceptance criteria coverage

- **WG-014:** valid passes · wrong source secret fails · expired timestamp fails · altered whitespace or body fails · two webhook ids for the same email and type both retained. Also covered: rotation (multiple source secrets and multi-signature headers), missing or malformed headers rejected before the library runs, and "no active secret" reported as an availability failure (503), not a credential failure (401).
- **WG-015:** supported email events normalize predictably (all 10 outgoing types, plus inbound, inbox and resource families) · inbound mail resolves only by approved aliases · an authenticated unknown type is quarantined with no delivery. Also: absent `email_id` is never invented, tags in object or array form, and invalid JSON, UTF-8 or schema is quarantined without values.
- **WG-016:** webhook-before-send-response is routed once logically (via token, then the send response binds idempotently; untagged events wait as *pending* until bound) · duplicate intent returns the same identity and token · conflicting token/email mapping quarantines · spoofed tags (`app_id`, forged token, another app's intent, a token from another source) grant nothing. Runs end to end through verify → normalize → resolve.
- **WG-026:** destination validates the signature (the receiver uses the official `standardwebhooks` library) · modified body fails · repeated attempt keeps the same `webhook-id` and event id with a new timestamp and signature · no redirects followed · no credentials leak (URL credentials rejected; results contain no secrets, response content or response headers).
- **WG-027:** deterministic schedule test · 429 and 503 each retry · permanent errors terminate · payload-free dead-letter records.

## Left for when the dependencies land

- **WG-014:** implement the WG-005 provider adapter interface; load the source secret set in WG-013; add real fixtures (WG-019).
- **WG-015:** confirm field names against real fixtures from a provider sandbox (WG-019); move the schemas into `packages/contracts` (WG-005).
- **WG-016 (depends on WG-011):**
  - Drizzle implementation of `OwnershipStore`, with unique constraints on (app, idempotency key), token digest, and (source, email id).
  - Authenticated HTTP endpoint for creating intents.
  - Optional sending wrapper.
  - Bounded retry window for *pending* resolution in WG-022.
  - Batch sends (one intent per email).
- **WG-026 (depends on WG-012, WG-025):**
  - Re-check the approved destination and active secret from PG on every attempt.
  - Store the serialized body once per delivery.
  - Mark success only from an observed 2xx, inside the WG-025 state machine.
- **WG-027 (depends on WG-025, WG-026):**
  - Write `due_at` and the new outbox row in one PG transaction.
  - Keep the attempt history and terminal reason.
  - Operator replay starts a new cycle.
  - Fail replay clearly once the payload has expired.
  - Settle the queue element after recording the decision, so the PersistedQueue library never repeats domain retries.

## Decisions to confirm with Angel

1. **Other 4xx statuses** (405, 409, 415, …), which the issue table doesn't list, are treated as permanent dead-letters without paging.
2. **TLS failures** retry within the normal budget, the same as other network errors.
3. **401 and 403** pause the destination rather than dead-lettering. Whether the current delivery is held for resume or dead-lettered is decided in WG-025/028.
4. **Max age** is 24h and the **Retry-After cap** is 2h. A Retry-After shorter than the scheduled delay never shortens it.
5. **Rotation overlap** allows at most 2 active signing secrets per subscription.
6. **Pending ownership window** (untagged event before binding): proposal 15 minutes, then quarantine.
7. **Inbound mail** to aliases of two different apps goes to both owners, since each is authorized for its own alias.
