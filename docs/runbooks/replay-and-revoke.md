# Runbook: replay, cancel, emergency revoke and reprocess (WG-029)

These are transactional use cases in `@webhook-gateway/db` (`operations.ts`).

- **Who calls them:** the management API (WG-031/032) exposes them, and the operator CLI (WG-033) calls that API. Never edit delivery rows by hand.
- **What every call writes:** each mutation commits together with its `audit_log` record and its work row.

**Actors:**

- An org **administrator** is scoped to an org and environment.
- An **application** can act only on its own deliveries.
- Anything outside the actor's scope is answered as `not_found`.
- Revoke and reprocess are administrator-only.

## Replay a delivery

`replayDelivery({ actor, deliveryId, reason, idempotencyKey })`

- **Eligible:** only terminal deliveries (`delivered`, `dead_letter`, `cancelled`).
  - `processing` → `in_progress`. Wait for the outcome; leases are not cancelled.
  - `pending` / `retrying` → `not_terminal`. It is already going to be attempted.
- **Requirements:** the grant must still be valid (`grant_revoked` otherwise) and the stored body must still exist (`payload_unavailable` otherwise).
- **Identity:** the delivery id stays the same, so the consumer sees the same `webhook-id` and can deduplicate.
- **Revision:** the delivery's pinned subscription revision is kept, so the URL is unchanged. Sending to a different URL is a new delivery policy, not a replay.
- **New cycle:**
  - `cycle` and `generation` go up by 1 and the attempt count resets, so attempt numbers restart at 1 in the new cycle;
  - the 24h max-age window restarts from the cycle start;
  - earlier attempt records are kept unchanged.
- **Idempotency:** the key is unique per application.
  - The same key with the same request returns the same replay (`repeated: true`) and creates nothing new.
  - The same key with a different delivery or reason → `idempotency_conflict`.

## Cancel a delivery

`cancelDelivery({ actor, deliveryId, reason })`

- **`pending` / `retrying` → `cancelled`:** the open work row is completed and attempt records are kept. Cancelling again returns `repeated: true`.
- **Other states:** `processing` → `in_progress`; `delivered` / `dead_letter` → `not_cancellable`.

## Emergency revoke

`revokeAppGrants({ actor: admin, appId, eventIds?, reason })`

- **Effect:** marks the application's grants as revoked (all of them, or only the listed events), and in the same transaction cancels its `pending` / `retrying` deliveries for those events.
- **Grants are kept:** they stay as revoked rows because deliveries reference them. No new attempt and no replay can use a revoked grant; the claim step cancels the delivery instead of sending it.
- **Already-sent requests cannot be recalled.** The result's `inFlight` counts requests sent right now. They get no further attempts, but the destination may already have received them.
- **Future events:** revoke covers existing grants only. To stop new routing to the application, also pause its subscriptions or suspend the application.

## Reprocess an event (restricted)

`reprocessEvent({ actor: admin, eventId, reason, idempotencyKey })`

- **Eligible:** only `quarantined` or `unresolved` events, after the cause is corrected (ownership bound, alias approved, adapter fixed). A routed event → `not_eligible`; use delivery replay for it.
- **Effect:** the event goes back to `pending` with a new routing work generation.
- **Routing reruns its checks:** it re-normalizes from the stored payload and re-checks ownership. If nothing was corrected, the event can end in the same state again.
- **Idempotency:** the key is unique per org, recorded in `reprocess_requests`.
