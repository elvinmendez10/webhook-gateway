/**
 * WG-030 example consumer: a Hono app under Bun that receives gateway deliveries with
 * @webhook-gateway/consumer, deduplicates them transactionally in PostgreSQL and applies conditional
 * ("only if newer") state updates, so retries, replays and out-of-order arrival are all safe.
 *
 *   FIXTURE_SIGNING_SECRET=whsec_… DATABASE_URL=postgres://… FIXTURE_PORT=4011 \
 *     bun run --cwd apps/fixtures consumer-example
 *
 * Send it a signed fixture:  bun run --cwd apps/fixtures consumer-example -- --send
 */
import { SQL, type TransactionSQL } from "bun"
import { Hono } from "hono"
import { createConsumer, eventTime, fixtureRequest, type ResendEmailEvent, receiptsTableSql, sqlDedupe } from "@webhook-gateway/consumer"

const secret = process.env.FIXTURE_SIGNING_SECRET
const databaseUrl = process.env.DATABASE_URL
const port = Number(process.env.FIXTURE_PORT ?? 4011)
if (!secret || !databaseUrl) {
	console.error("set FIXTURE_SIGNING_SECRET (whsec_…) and DATABASE_URL")
	process.exit(1)
}

if (process.argv.includes("--send")) {
	const request = fixtureRequest({
		url: `http://127.0.0.1:${port}/webhooks/gateway`,
		secret,
		event: { type: "com.resend.email.delivered", data: { email_id: crypto.randomUUID(), created_at: new Date().toISOString() } },
	})
	const response = await fetch(request)
	console.log(JSON.stringify({ msg: "fixture sent", status: response.status, deliveryId: request.headers.get("webhook-id") }))
	process.exit(0)
}

const sql = new SQL(databaseUrl)
// Your own migrations would create these; done inline to keep the example self-contained.
await sql.unsafe(receiptsTableSql())
await sql.unsafe(`create table if not exists example_email_status (
	email_id text primary key,
	status text not null,
	event_time timestamptz not null
)`)

/** Never trust arrival order: only a newer event may overwrite the stored status. */
const setStatus =
	(status: string) =>
	async (event: ResendEmailEvent, { tx }: { tx: TransactionSQL }) => {
		await tx`
		insert into example_email_status (email_id, status, event_time)
		values (${event.data.email_id}, ${status}, ${eventTime(event)})
		on conflict (email_id) do update set status = excluded.status, event_time = excluded.event_time
		where example_email_status.event_time < excluded.event_time`
	}

const consumer = createConsumer<TransactionSQL>({
	secrets: [secret],
	// Explicit choice for types this app has no handler for: acknowledge and ignore them.
	unknownEvents: "ignore",
	dedupe: sqlDedupe(sql),
	handlers: {
		"com.resend.email.delivered": setStatus("delivered"),
		"com.resend.email.bounced": setStatus("bounced"),
		"com.resend.email.complained": setStatus("complained"),
	},
	// Ids and outcome only: never log bodies or secrets.
	onOutcome: ({ status, outcome, deliveryId, type }) => console.log(JSON.stringify({ msg: "delivery", status, outcome, deliveryId, type })),
})

const app = new Hono()
app.post("/webhooks/gateway", (c) => consumer.handle(c.req.raw))
app.get("/health", (c) => c.json({ ok: true }))

const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: app.fetch })
console.log(JSON.stringify({ msg: "example consumer listening", url: `http://127.0.0.1:${server.port}/webhooks/gateway` }))
