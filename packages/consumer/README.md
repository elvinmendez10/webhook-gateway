# @webhook-gateway/consumer

Receiving SDK for applications that get events from the Webhook Gateway (WG-030).

- **What it does:** verifies Standard Webhooks signatures, decodes the CloudEvents envelope, sends each event to a typed handler, and deduplicates deliveries in your own database transaction.
- **Dependencies:** only `standardwebhooks`.
- **Runtimes:** Bun, Node, Deno and Workers (Fetch API `Request`/`Response`), plus a framework-neutral `process(body, headers)`.

```ts
import { SQL, type TransactionSQL } from "bun"
import { createConsumer, eventTime, sqlDedupe } from "@webhook-gateway/consumer"

const sql = new SQL(process.env.DATABASE_URL!)
const consumer = createConsumer<TransactionSQL>({
	secrets: [process.env.GATEWAY_SIGNING_SECRET!], // whsec_…; add the previous one during rotation
	unknownEvents: "ignore", // explicit: "ignore" (2xx) or "reject" (422, dead-lettered)
	dedupe: sqlDedupe(sql), // receipts table: see receiptsTableSql()
	handlers: {
		"com.resend.email.bounced": async (event, { tx }) => {
			await tx`update contacts set email_status = 'bounced', status_at = ${eventTime(event)}
			         where email_id = ${event.data.email_id} and status_at < ${eventTime(event)}`
		},
	},
})

// Hono: app.post("/webhooks/gateway", (c) => consumer.handle(c.req.raw))
```

A complete runnable example (Hono under Bun, PostgreSQL) is in `apps/fixtures/src/consumer-example.ts`.

## What the gateway guarantees, and what you must do

**At-least-once delivery.**

- **Why repeats happen:** a delivery is retried until your endpoint answers 2xx. A lost acknowledgement (your commit succeeded but the response timed out) means the same delivery arrives again.
- **What stays the same:** the delivery id (`webhook-id`) is identical on every retry and on operator replays.
- **What to do:** always configure `dedupe`.

**Transactional deduplication.**

- **How it works:** `sqlDedupe` inserts the dedupe key into a table with a unique constraint, in the same transaction as your handler's writes, so make every state change through `tx`.
- **Repeats:** a repeat finds the key and is answered 200 without running the handler.
- **Failures:** if your handler throws, everything rolls back (key included), the SDK answers 500, and the gateway retries.
- **Concurrency:** concurrent duplicates wait on the unique index, then see the key.
- **Pruning:** keep receipts longer than the redelivery window (24h of retries, plus replays at any time). For example, prune after 30 days.
- **Other databases:** with a database other than PostgreSQL, or Convex, implement `DedupeStore` with the same rule: key and effects commit together or not at all.

**Dedupe keys.**

- `"delivery"` (default): one delivery.
- `"event"`: one gateway event (`event.id`), for an application that subscribes several endpoints to the same events but wants the business effect once.
- A function: business-level keys, such as `` (d) => `email:${d.event.data.email_id}:${d.event.type}` ``.

**External side effects.**

- **The problem:** sending an email, charging a card or calling another API can't join your database transaction.
- **The fix:** write an outbox row inside the handler's transaction, then perform the call afterwards using the provider's own idempotency key. Never perform the call inside the handler and hope the commit succeeds.

**No ordering guarantee.**

- **Why:** retries, replays, parallel delivery and provider behaviour all mean events can arrive in any order.
- **What to do:** never infer order from arrival. Use conditional updates keyed on the event time (`eventTime(event)`, the provider's timestamp), such as "only update if this event is newer than what I stored", or model states that only move forward.

**Status codes the gateway understands:**

| Your response                                    | Gateway behaviour                                                          |
| ------------------------------------------------ | -------------------------------------------------------------------------- |
| 2xx                                              | Delivered; never retried                                                   |
| 401 / 403                                        | Destination paused, operator alerted (wrong secret, clock skew over 5 min) |
| 400, 413, 422, other 4xx                         | Dead-lettered; retrying the same bytes cannot help                         |
| 408, 425, 429 (with `Retry-After`), 5xx, timeout | Retried with backoff (attempts after 15s, 1m, 5m, 30m, 2h; max 24h)        |

`createConsumer` answers with these codes for you:

- **401:** a bad signature;
- **400:** an authentic but malformed body;
- **413:** a body that's too large;
- **422:** an unknown type under `"reject"`;
- **500:** the handler threw;
- **204:** processed or ignored;
- **200:** a duplicate.

## Signing secrets and rotation

- **Format:** each subscription has its own `whsec_` secret.
- **During rotation:** the gateway signs with both the current and the previous secret, so configure both: `secrets: [current, previous]`.
- **After rotation:** remove the previous secret once rotation completes.
- **Timestamps:** older or newer than 5 minutes are rejected, so keep the receiving host's clock in sync (NTP).

## Testing your handlers

```ts
import { fixtureRequest, fixtureSecret } from "@webhook-gateway/consumer"

const secret = fixtureSecret()
const response = await consumer.handle(
	fixtureRequest({ secret, event: { type: "com.resend.email.bounced", data: { email_id: "em_1" } }, deliveryId: "d-1" }),
)
// Send the same deliveryId again to test your deduplication.
```

`fixtureEvent` builds the exact body bytes the gateway would send, and `signFixture` signs it for one attempt.
