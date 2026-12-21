/**
 * WG-030 acceptance against PostgreSQL (Bun SQL): transactional deduplication and conditional updates.
 * The business table is a stand-in for a consumer app's own state (latest status per email).
 */
import { SQL, type TransactionSQL } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createFreshDatabase } from "@webhook-gateway/testing"
import {
	createConsumer,
	eventTime,
	fixtureRequest,
	fixtureSecret,
	type ResendEmailEvent,
	receiptsTableSql,
	sqlDedupe,
} from "../../src/index.ts"

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
const secret = fixtureSecret()

beforeAll(async () => {
	fresh = await createFreshDatabase()
	sql = new SQL(fresh.url, { max: 20 })
	await sql.unsafe(receiptsTableSql())
	await sql.unsafe(`create table email_status (
		email_id text primary key,
		status text not null,
		event_time timestamptz not null,
		updates int not null default 1
	)`)
})

afterAll(async () => {
	await sql?.close()
	await fresh?.drop()
})

/** Conditional update: only a newer event may change the stored status (never trust arrival order). */
const applyStatus =
	(status: string) =>
	async (event: ResendEmailEvent, { tx }: { tx: TransactionSQL }) => {
		await tx`
		insert into email_status (email_id, status, event_time)
		values (${event.data.email_id}, ${status}, ${eventTime(event)})
		on conflict (email_id) do update
		set status = excluded.status, event_time = excluded.event_time, updates = email_status.updates + 1
		where email_status.event_time < excluded.event_time`
	}

let failOnce: string | undefined
/** Built per test, after beforeAll opened the connection. */
const makeConsumer = () =>
	createConsumer<TransactionSQL>({
		secrets: [secret],
		unknownEvents: "ignore",
		dedupe: sqlDedupe(sql),
		handlers: {
			"com.resend.email.delivered": applyStatus("delivered"),
			"com.resend.email.bounced": async (event, context) => {
				await applyStatus("bounced")(event, context)
				if (failOnce === event.data.email_id) {
					failOnce = undefined
					throw new Error("crash after the write, before commit")
				}
			},
		},
	})

const status = async (emailId: string) => {
	const [row] = await sql`select status, updates from email_status where email_id = ${emailId}`
	return row as { status: string; updates: number } | undefined
}
const event = (type: string, emailId: string, time: Date) => ({ type, data: { email_id: emailId, created_at: time.toISOString() }, time })

describe("WG-030 transactional deduplication (PostgreSQL)", () => {
	test("a repeated delivery (lost acknowledgement) changes business state once and is acknowledged both times", async () => {
		const app = makeConsumer()
		const delivery = { secret, event: event("com.resend.email.delivered", "em_dup", new Date()), deliveryId: "d-lost-ack" }
		expect((await app.handle(fixtureRequest(delivery))).status).toBe(204)
		// The gateway never saw that 204 and retries the same delivery id with a fresh signature.
		expect((await app.handle(fixtureRequest({ ...delivery, at: new Date(Date.now() + 15_000) }))).status).toBe(200)
		expect(await status("em_dup")).toEqual({ status: "delivered", updates: 1 })
		const [receipts] = await sql`select count(*)::int as n from webhook_receipts where dedupe_key = 'delivery:d-lost-ack'`
		expect(receipts.n).toBe(1)
	})

	test("concurrent duplicates block on the unique key: exactly one applies", async () => {
		const app = makeConsumer()
		const delivery = { secret, event: event("com.resend.email.delivered", "em_race", new Date()), deliveryId: "d-race" }
		const responses = await Promise.all(Array.from({ length: 10 }, () => app.handle(fixtureRequest(delivery))))
		expect(responses.map((r) => r.status).toSorted()).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 204])
		expect(await status("em_race")).toEqual({ status: "delivered", updates: 1 })
	})

	test("a failure after the write rolls back the receipt and the write; the retry applies once", async () => {
		const app = makeConsumer()
		failOnce = "em_crash"
		const delivery = { secret, event: event("com.resend.email.bounced", "em_crash", new Date()), deliveryId: "d-crash" }
		expect((await app.handle(fixtureRequest(delivery))).status).toBe(500)
		expect(await status("em_crash")).toBeUndefined()
		expect((await app.handle(fixtureRequest(delivery))).status).toBe(204)
		expect((await app.handle(fixtureRequest(delivery))).status).toBe(200)
		expect(await status("em_crash")).toEqual({ status: "bounced", updates: 1 })
	})

	test("out-of-order delivery: an older event arriving later never overwrites newer state", async () => {
		const app = makeConsumer()
		const t1 = new Date("2026-12-21T12:00:00Z")
		const t2 = new Date("2026-12-21T12:00:05Z")
		// The bounce (newer) arrives first, the delivered (older) afterwards.
		await app.handle(fixtureRequest({ secret, event: event("com.resend.email.bounced", "em_order", t2), deliveryId: "d-order-2" }))
		await app.handle(fixtureRequest({ secret, event: event("com.resend.email.delivered", "em_order", t1), deliveryId: "d-order-1" }))
		expect(await status("em_order")).toEqual({ status: "bounced", updates: 1 })
	})
})
