/**
 * WG-026 acceptance: destination validates signature, modified body fails verification, repeated attempt
 * uses same delivery/event IDs but updated timestamp, and no redirects or credentials leak.
 * The receiver below is the "test receiver" deliverable: it verifies with the official
 * `standardwebhooks` library, as a consumer would.
 */
import type { Server } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Duration, Effect, Fiber } from "effect"
import { Webhook } from "standardwebhooks"
import { EnvelopeError, serializeEnvelope } from "../src/delivery/envelope.ts"
import { sendWebhook, type TransportResult } from "../src/delivery/transport.ts"
import { generateSigningSecret, signDelivery, SigningError } from "../src/security/standard-webhooks.ts"

const secret = generateSigningSecret()
const nextSecret = generateSigningSecret()

interface Received {
	readonly path: string
	readonly headers: Record<string, string>
	readonly body: string
	readonly verified: boolean
}
const received: Received[] = []
let abortedRequests = 0
let server: Server<undefined>
let base: string

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url)
			const body = await request.text()
			const headers = Object.fromEntries(request.headers.entries())
			let verified = false
			try {
				new Webhook(url.searchParams.get("secret") === "next" ? nextSecret : secret).verify(body, headers)
				verified = true
			} catch {
				verified = false
			}
			received.push({ path: url.pathname, headers, body, verified })
			switch (url.pathname) {
				case "/ok":
					return new Response(null, { status: verified ? 204 : 401 })
				case "/redirect":
					return new Response(null, { status: 302, headers: { location: `${base}/redirect-target` } })
				case "/redirect-target":
					return new Response("should never be reached", { status: 200 })
				case "/slow":
					request.signal.addEventListener("abort", () => abortedRequests++)
					await Bun.sleep(3000)
					return new Response(null, { status: 204 })
				case "/big":
					return new Response("x".repeat(1024 * 1024), { status: 200, headers: { "x-internal-secret": "leak-me" } })
				case "/throttled":
					return new Response("slow down", { status: 429, headers: { "retry-after": "120" } })
				default:
					return new Response(null, { status: 404 })
			}
		},
	})
	base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

const envelopeBody = () =>
	serializeEnvelope({
		id: "evt_01JFQ0Z9",
		source: "/sources/resend-prod",
		type: "com.resend.email.delivered",
		subject: "email/4ef9a417-02e9-4d39-ad75-9611e0fcc33c",
		time: new Date("2026-12-21T13:00:00Z"),
		schemaversion: "1",
		data: { email_id: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c", to: ["delivered@resend.dev"] },
	})

const send = (path: string, opts: { body?: string; secrets?: string[]; now?: Date; timeout?: Duration.Input } = {}) => {
	const body = opts.body ?? envelopeBody()
	const signedHeaders = signDelivery({ deliveryId: "dlv_01JFQ1A2", body, secrets: opts.secrets ?? [secret], now: opts.now ?? new Date() })
	return Effect.runPromise(
		sendWebhook({
			url: `${base}${path}`,
			body,
			signedHeaders,
			correlationId: "corr_123",
			allowInsecureHttp: true,
			...(opts.timeout ? { timeout: opts.timeout } : {}),
		}),
	)
}

describe("WG-026 envelope", () => {
	test("serialization is deterministic regardless of key order", () => {
		const a = serializeEnvelope({ id: "e1", source: "/s", type: "t", time: new Date(0), schemaversion: "1", data: { b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } } })
		const b = serializeEnvelope({ id: "e1", source: "/s", type: "t", time: new Date(0), schemaversion: "1", data: { a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 } })
		expect(a).toBe(b)
		expect(Object.keys(JSON.parse(a))).toEqual(["specversion", "id", "source", "type", "time", "datacontenttype", "schemaversion", "data"])
	})

	test("rejects values that cannot round-trip as JSON", () => {
		expect(() => serializeEnvelope({ id: "e", source: "/s", type: "t", time: new Date(0), schemaversion: "1", data: { n: Number.NaN } })).toThrow(EnvelopeError)
		expect(() => serializeEnvelope({ id: "e", source: "/s", type: "t", time: new Date(0), schemaversion: "1", data: { d: new Date() as never } })).toThrow(EnvelopeError)
	})
})

describe("WG-026 signing and transport", () => {
	test("destination validates the signature", async () => {
		const result = await send("/ok")
		expect(result).toMatchObject({ _tag: "Response", status: 204 })
		const last = received.at(-1)!
		expect(last.verified).toBe(true)
		expect(last.headers["webhook-id"]).toBe("dlv_01JFQ1A2")
		expect(last.headers["x-gateway-correlation-id"]).toBe("corr_123")
		expect(last.headers["content-type"]).toBe("application/json")
	})

	test("a modified body fails verification", () => {
		const body = envelopeBody()
		const headers = signDelivery({ deliveryId: "dlv_x", body, secrets: [secret], now: new Date() })
		expect(() => new Webhook(secret).verify(body.replace("delivered@resend.dev", "x@evil.test"), { ...headers })).toThrow()
		expect(() => new Webhook(secret).verify(`${body}\n`, { ...headers })).toThrow()
	})

	test("repeated attempt: same delivery id and event id, fresh timestamp and signature", async () => {
		const t1 = new Date(Date.now() - 60_000)
		const t2 = new Date()
		await send("/ok", { now: t1 })
		const first = received.at(-1)!
		await send("/ok", { now: t2 })
		const second = received.at(-1)!
		expect(first.verified && second.verified).toBe(true)
		expect(second.headers["webhook-id"]).toBe(first.headers["webhook-id"])
		expect(JSON.parse(second.body).id).toBe(JSON.parse(first.body).id)
		expect(second.body).toBe(first.body)
		expect(Number(second.headers["webhook-timestamp"])).toBeGreaterThan(Number(first.headers["webhook-timestamp"]))
		expect(second.headers["webhook-signature"]).not.toBe(first.headers["webhook-signature"])
	})

	test("rotation overlap: both secrets sign, receivers on either secret verify", async () => {
		await send("/ok", { secrets: [nextSecret, secret] })
		expect(received.at(-1)!.verified).toBe(true)
		await send("/ok?secret=next", { secrets: [nextSecret, secret] })
		expect(received.at(-1)!.verified).toBe(true)
		expect(received.at(-1)!.headers["webhook-signature"]!.split(" ")).toHaveLength(2)
		expect(() => signDelivery({ deliveryId: "d", body: "{}", secrets: [secret, nextSecret, generateSigningSecret()], now: new Date() })).toThrow(SigningError)
		expect(() => signDelivery({ deliveryId: "d", body: "{}", secrets: [], now: new Date() })).toThrow(SigningError)
	})

	test("redirects are not followed", async () => {
		const before = received.filter((r) => r.path === "/redirect-target").length
		const result = await send("/redirect")
		expect(result).toMatchObject({ _tag: "Response", status: 302 })
		expect(received.filter((r) => r.path === "/redirect-target").length).toBe(before)
	})

	test("credentials and insecure URLs are rejected before any request", async () => {
		const body = envelopeBody()
		const signedHeaders = signDelivery({ deliveryId: "d1", body, secrets: [secret], now: new Date() })
		const count = received.length
		const withCreds = await Effect.runPromise(Effect.exit(sendWebhook({ url: `http://user:pass@127.0.0.1:${server.port}/ok`, body, signedHeaders, allowInsecureHttp: true })))
		const insecure = await Effect.runPromise(Effect.exit(sendWebhook({ url: `${base}/ok`, body, signedHeaders })))
		const invalid = await Effect.runPromise(Effect.exit(sendWebhook({ url: "not a url", body, signedHeaders })))
		expect(JSON.stringify([withCreds, insecure, invalid])).toContain("credentials_in_url")
		expect(JSON.stringify(insecure)).toContain("insecure_url")
		expect(JSON.stringify(invalid)).toContain("invalid_url")
		expect(received.length).toBe(count)
	})

	test("results never carry secrets, response content or response headers", async () => {
		const result = await send("/big")
		const serialized = JSON.stringify(result)
		expect(serialized).not.toContain(secret.slice(6))
		expect(serialized).not.toContain("leak-me")
		expect(serialized).not.toContain("xxxx")
		expect(result).toMatchObject({ _tag: "Response", status: 200 })
		expect((result as Extract<TransportResult, { _tag: "Response" }>).bodyBytesRead).toBeLessThanOrEqual(4096)
	})

	test("Retry-After is surfaced for the retry policy", async () => {
		expect(await send("/throttled")).toMatchObject({ _tag: "Response", status: 429, retryAfter: "120" })
	})

	test("bounded timeout reports a network timeout", async () => {
		const result = await send("/slow", { timeout: "300 millis" })
		expect(result).toMatchObject({ _tag: "NetworkError", reason: "timeout" })
		expect(result.durationMs).toBeLessThan(1500)
	})

	test("interruption aborts the in-flight request", async () => {
		const before = abortedRequests
		const body = envelopeBody()
		const fiber = Effect.runFork(
			sendWebhook({ url: `${base}/slow`, body, signedHeaders: signDelivery({ deliveryId: "d2", body, secrets: [secret], now: new Date() }), allowInsecureHttp: true }),
		)
		await Bun.sleep(200)
		await Effect.runPromise(Fiber.interrupt(fiber))
		await Bun.sleep(200)
		expect(abortedRequests).toBeGreaterThan(before)
	})

	test("connection refused is a network error, not a success", async () => {
		const closed = Bun.serve({ port: 0, fetch: () => new Response(null) })
		const port = closed.port
		closed.stop(true)
		const body = envelopeBody()
		const result = await Effect.runPromise(
			sendWebhook({ url: `http://127.0.0.1:${port}/ok`, body, signedHeaders: signDelivery({ deliveryId: "d3", body, secrets: [secret], now: new Date() }), allowInsecureHttp: true }),
		)
		expect(result).toMatchObject({ _tag: "NetworkError", reason: "connection" })
	})
})
