# 0001: How the gateway identifies which app owns a Resend email

Status: **Accepted** (Elvin, 2026-12-21; recommended approach chosen per the user's direction) · Tasks: WG-011, WG-015, WG-016, WG-040

## Problem

All apps share one Resend account, and every Resend webhook carries every app's events. The gateway must route each email event to the app that sent the email and to nobody else (spec invariant 5: a tag, recipient, provider account or filter alone cannot grant access). Existing apps send directly to Resend, so the gateway never sees their send calls.

## Decision: gateway-issued correlation ID, carried in a Resend tag

1. **Send intent.** Before sending, the app calls the gateway with its app credential and an idempotency key. The gateway returns an intent id and an opaque correlation token `gwt_<43 chars>`.
   - The token is `HMAC-SHA256(gateway key, intentId)`, so it is unguessable and can be re-derived for idempotent retries.
   - Only its SHA-256 digest is stored.
2. **Send.** The app sends through Resend as it does today, adding one tag: `gw_ct=<token>`. The `gw_` tag prefix is reserved; caller tags using it are rejected by the optional sending wrapper.
3. **Resolve.** Resend returns tags in its email webhooks. On an outgoing-email event:
   - **Token present:** look up the intent by token digest. The app and environment come from the intent. The `email_id` is bound to the intent (a confirmed binding).
   - **No token, but a confirmed binding exists for `email_id`:** route to that binding's app.
   - **No token and no binding yet** (the webhook arrived before the send response): _pending_. WG-022 retries resolution for a bounded window, then quarantines.
4. **Trusted binding.** When the gateway's own sending wrapper performs the Resend call, it binds `email_id` from the API response directly. Client-reported email ids are never trusted on their own; they only become routable once a token-bearing event confirms them.
5. **Quarantine, never fan out:** unknown token, token from another source, or one `email_id` bound to two intents.
6. **Inbound mail (`email.received`, no tags):** routed only by exact match on approved recipient aliases (`to`, `cc`, `received_for`). Each matched alias owner is authorized; no other app is.

## Why not the alternatives

| Option                                      | Rejected because                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Static per-app tag (`app_id=agt-engine`)    | Anyone with Resend access, or anyone who sees one webhook, can forge it. The spec says an arbitrary app_id is only a hint |
| Sender domain only                          | Several apps share domains; environments share domains; unprovable                                                        |
| Client registers `email_id` after sending   | Any app could claim another app's email id (WG-016 forbids it) unless reconciled; the token gives that proof for free     |
| Gateway sends every email (mandatory proxy) | Strongest, but forces every existing app to change its email path at cutover. Kept as an _optional_ wrapper               |

## Cost to existing apps at cutover (WG-040)

Each existing app needs one gateway call before sending, plus one extra tag on the send. agt-engine's `@convex-dev/resend` send accepts tags. The consumer SDK (WG-030) will offer a helper. Events for emails sent before cutover carry no token, so they are pending until their window expires and are then quarantined. Run the cutover per app with the rollback in WG-040.

## Open for Angel

- Window length for pending resolution (proposal: 15 minutes, aligned with Resend's early retries).
- Whether the optional sending wrapper ships in the first release or after cutover.

## Implementation notes (WG-016, 2026-12-21)

- **Endpoints:** `POST /v1/send-intents`, `POST /v1/resend/emails` and `/v1/resend/emails/batch` on the **public** listener, authenticated with per-app keys (`gwk_…`, digest-only storage). Apps such as agt-engine run on external platforms and cannot reach the private management listener. **This deviates from WG-006 ("public = provider paths + health only"); confirm with Angel.**
- **Uncertain sends:** the wrapper sends with `Idempotency-Key: gw-intent/<intentId>` (batches: `gw-batch/<appId>/<key>`). An uncertain outcome is retried with the same key; past 23h the gateway refuses to re-send (`reconcile_required`).
