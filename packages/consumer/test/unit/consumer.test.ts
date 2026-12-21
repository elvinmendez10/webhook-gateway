import { describe, expect, test } from "bun:test"
import { serializeEnvelope } from "@webhook-gateway/contracts"
import { generateSigningSecret, signDelivery } from "@webhook-gateway/security"
import {
	type ConsumerOutcome,
	createConsumer,
	decodeEvent,
	fixtureEvent,
	fixtureRequest,
	fixtureSecret,
	InvalidSignatureError,
	MalformedEventError,
	makeVerifier,
	memoryDedupe,
	type ResendEmailEvent,
	signFixture,
} from "../../src/index.ts"

const secret = fixtureSecret()
const delivered = { type: "com.resend.email.delivered", data: { email_id: "em_1", created_at: "2026-12-21T12:00:00Z" } }

describe("verification", () => {
	test("accepts a body signed by the gateway's own signer and envelope serializer", () => {
		const gatewaySecret = generateSigningSecret()
		const body = serializeEnvelope({
			id: crypto.randomUUID(),
			source: "/sources/src_abcdefghijklmnop",
			type: "com.resend.email.delivered",
			time: new Date("2026-12-21T12:00:00Z"),
			schemaversion: "1",
			data: { email_id: "em_1", to: ["a@example.com"] },
		})
		const headers = signDelivery({ deliveryId: "d-1", body, secrets: [gatewaySecret], now: new Date() })
		const verified = makeVerifier([gatewaySecret])(body, headers)
		expect(verified.deliveryId).toBe("d-1")
		expect(verified.event.type).toBe("com.resend.email.delivered")
		expect(verified.event.data).toEqual({ email_id: "em_1", to: ["a@example.com"] })
		// The SDK's fixture builder produces the same bytes as the gateway for the same event.
		const fixture = fixtureEvent({ ...verified.event, time: new Date(verified.event.time) })
		expect(fixture.body).toBe(body)
	})

	test("rotation: either the current or the previous secret verifies; others do not", () => {
		const previous = fixtureSecret()
		const { body } = fixtureEvent(delivered)
		const verify = makeVerifier([secret, previous])
		expect(verify(body, signFixture({ secret: previous, body })).event.id).toBeString()
		expect(() => verify(body, signFixture({ secret: fixtureSecret(), body }))).toThrow(InvalidSignatureError)
		expect(() => makeVerifier([])).toThrow()
		expect(() => makeVerifier([secret, previous, fixtureSecret()])).toThrow()
	})

	test("tampered body, missing headers and stale timestamps are rejected", () => {
		const { body } = fixtureEvent(delivered)
		const verify = makeVerifier([secret])
		const headers = signFixture({ secret, body })
		expect(() => verify(body.replace("em_1", "em_2"), headers)).toThrow(InvalidSignatureError)
		expect(() => verify(body, { ...headers, "webhook-signature": undefined })).toThrow(InvalidSignatureError)
		const old = signFixture({ secret, body, at: new Date(Date.now() - 10 * 60_000) })
		expect(() => verify(body, old)).toThrow(InvalidSignatureError)
	})

	test("an authentic but malformed body is a MalformedEventError (fields named, values never echoed)", () => {
		for (const body of [
			"not json",
			"[]",
			JSON.stringify({ specversion: "0.3" }),
			JSON.stringify({ ...fixtureEvent(delivered).event, data: [] }),
		]) {
			expect(() => makeVerifier([secret])(body, signFixture({ secret, body }))).toThrow(MalformedEventError)
		}
		expect(() => decodeEvent(JSON.stringify({ ...fixtureEvent(delivered).event, time: "yesterday" }))).toThrow('invalid "time"')
	})
})

describe("consumer", () => {
	test("typed handlers receive the decoded event and the stable delivery id", async () => {
		const seen: Array<{ emailId: string; deliveryId: string }> = []
		const consumer = createConsumer({
			secrets: [secret],
			unknownEvents: "reject",
			handlers: {
				"com.resend.email.delivered": (event: ResendEmailEvent, { deliveryId }) => {
					seen.push({ emailId: event.data.email_id, deliveryId })
				},
			},
		})
		const response = await consumer.handle(fixtureRequest({ secret, event: delivered, deliveryId: "d-typed" }))
		expect(response.status).toBe(204)
		expect(seen).toEqual([{ emailId: "em_1", deliveryId: "d-typed" }])
	})

	test("unknown types follow the explicit policy; '*' catches everything else", async () => {
		const other = { type: "com.resend.domain.created", data: { id: "dom_1" } }
		const ignore = createConsumer({ secrets: [secret], unknownEvents: "ignore", handlers: {} })
		const reject = createConsumer({ secrets: [secret], unknownEvents: "reject", handlers: {} })
		const wildcard: string[] = []
		const star = createConsumer({
			secrets: [secret],
			unknownEvents: "reject",
			handlers: { "*": (event) => void wildcard.push(event.type) },
		})
		expect((await ignore.handle(fixtureRequest({ secret, event: other }))).status).toBe(204)
		expect((await reject.handle(fixtureRequest({ secret, event: other }))).status).toBe(422)
		expect((await star.handle(fixtureRequest({ secret, event: other }))).status).toBe(204)
		expect(wildcard).toEqual(["com.resend.domain.created"])
	})

	test("status codes match the gateway retry policy", async () => {
		const outcomes: ConsumerOutcome[] = []
		const consumer = createConsumer({
			secrets: [secret],
			unknownEvents: "reject",
			maxBodyBytes: 2_000,
			onOutcome: (o) => outcomes.push(o),
			handlers: {
				"com.resend.email.bounced": () => {
					throw new Error("db down")
				},
			},
		})
		const unsigned = new Request("http://localhost/hook", { method: "POST", body: fixtureEvent(delivered).body })
		expect((await consumer.handle(unsigned)).status).toBe(401)
		const bad = "{}"
		expect(
			(
				await consumer.handle(
					new Request("http://localhost/hook", { method: "POST", headers: signFixture({ secret, body: bad }), body: bad }),
				)
			).status,
		).toBe(400)
		const failing = await consumer.handle(
			fixtureRequest({ secret, event: { type: "com.resend.email.bounced", data: { email_id: "em_9" } } }),
		)
		expect(failing.status).toBe(500)
		const big = fixtureRequest({ secret, event: { type: "com.resend.email.delivered", data: { blob: "x".repeat(5_000) } } })
		expect((await consumer.handle(big)).status).toBe(413)
		expect((await consumer.handle(new Request("http://localhost/hook"))).status).toBe(405)
		expect(outcomes.map((o) => o.outcome)).toEqual(["invalid_signature", "malformed", "failed", "too_large"])
		expect(outcomes.find((o) => o.outcome === "failed")?.error).toBeInstanceOf(Error)
	})

	test("a duplicate delivery is processed once and still acknowledged; a failed attempt can be retried", async () => {
		let effects = 0
		let failNext = true
		const dedupe = memoryDedupe()
		const consumer = createConsumer({
			secrets: [secret],
			unknownEvents: "reject",
			dedupe,
			handlers: {
				"com.resend.email.delivered": () => {
					if (failNext) {
						failNext = false
						throw new Error("transient")
					}
					effects++
				},
			},
		})
		const send = () => consumer.handle(fixtureRequest({ secret, event: { ...delivered, id: "evt-1" }, deliveryId: "d-dup" }))
		expect((await send()).status).toBe(500) // rolled back: the key is released
		expect((await send()).status).toBe(204)
		expect((await send()).status).toBe(200) // duplicate (e.g. the acknowledgement was lost)
		const concurrent = await Promise.all(Array.from({ length: 5 }, send))
		expect(concurrent.map((r) => r.status)).toEqual([200, 200, 200, 200, 200])
		expect(effects).toBe(1)
		expect([...dedupe.keys]).toEqual(["delivery:d-dup"])
	})

	test("dedupeKey 'event' applies the business effect once across several endpoints of one application", async () => {
		let effects = 0
		const dedupe = memoryDedupe()
		const consumer = createConsumer({
			secrets: [secret],
			unknownEvents: "reject",
			dedupe,
			dedupeKey: "event",
			handlers: { "com.resend.email.delivered": () => void effects++ },
		})
		// Same gateway event, delivered to two subscriptions of the same app: two delivery ids.
		await consumer.handle(fixtureRequest({ secret, event: { ...delivered, id: "evt-shared" }, deliveryId: "d-a" }))
		await consumer.handle(fixtureRequest({ secret, event: { ...delivered, id: "evt-shared" }, deliveryId: "d-b" }))
		expect(effects).toBe(1)
	})
})
