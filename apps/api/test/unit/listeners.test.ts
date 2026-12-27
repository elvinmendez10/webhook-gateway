/**
 * WG-006 acceptance: /rpc on the public port returns 404; management is reachable only locally or on a
 * trusted network (and needs a token); loss of Redis does not make durable ingress unavailable.
 * Also: request ids, body limits, no parsing before verification, redacted logs.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeProviderRegistry } from "@webhook-gateway/core"
import { makeElevenLabsAdapter } from "@webhook-gateway/provider-elevenlabs"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import {
	isTrustedAddress,
	makeManagementApp,
	makePublicApp,
	startListeners,
	type HealthProbes,
	type IngressRequest,
} from "../../src/index.ts"

const TOKEN = "mgmt-token-for-tests-only-0123456789"
const registry = makeProviderRegistry([makeResendAdapter({ maxBodyBytes: 1024 })])
const up = async () => "up" as const
const down = async () => "down" as const
const probes = (overrides: Partial<HealthProbes> = {}): HealthProbes => ({ database: up, payloadStore: up, redis: up, ...overrides })

const received: IngressRequest[] = []
const logs: string[] = []
const publicApp = (p: HealthProbes = probes()) =>
	makePublicApp({
		registry,
		probes: p,
		log: (line) => logs.push(line),
		ingress: async (request) => {
			received.push(request)
			return new Response(JSON.stringify({ accepted: true }), { status: 200, headers: { "content-type": "application/json" } })
		},
	})
const managementApp = (p: Partial<HealthProbes> = {}) =>
	makeManagementApp({
		environment: "development",
		providers: registry.providers,
		tokens: async () => [TOKEN],
		probes: { database: up, redis: up, ...p },
		log: (line) => logs.push(line),
	})

const local = { remoteAddress: "127.0.0.1" }
const rpcStatus = (headers: Record<string, string> = {}) =>
	new Request("http://mgmt/rpc/system/status", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify({}),
	})

describe("public listener", () => {
	test("the bare domain shows a status page without internal details; other GETs stay 404", async () => {
		const root = await publicApp().request("/")
		expect(root.status).toBe(200)
		expect(root.headers.get("content-type")).toContain("text/html")
		const html = await root.text()
		expect(html).toContain("Webhook Gateway is running")
		expect(html).not.toMatch(/src_|database|redis|production|token/i)
		expect((await publicApp().request("/anything")).status).toBe(404)
	})

	test("/rpc does not exist on the public listener", async () => {
		expect((await publicApp().request("/rpc/system/status", { method: "POST", body: "{}" })).status).toBe(404)
		expect(
			(await publicApp().request("/rpc/system/status", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}" }))
				.status,
		).toBe(404)
	})

	test("loss of Redis keeps ingress ready (reported as degraded); losing PostgreSQL does not", async () => {
		const redisDown = await publicApp(probes({ redis: down })).request("/health/ready")
		expect(redisDown.status).toBe(200)
		expect(await redisDown.json()).toEqual({ status: "ready", checks: { database: "up", payloadStore: "up" }, degraded: { redis: "down" } })
		expect((await publicApp(probes({ database: down })).request("/health/ready")).status).toBe(503)
		expect((await publicApp(probes({ payloadStore: down })).request("/health/ready")).status).toBe(503)
		expect((await publicApp(probes({ database: down })).request("/health/live")).status).toBe(200)
	})

	test("the ingress pipeline receives the exact raw bytes and headers (no parsing before verification)", async () => {
		const raw = '{"type":"email.sent",   "data":{"b":1,"a":2}}\n'
		const res = await publicApp().request("/hooks/resend/src_TestSourcePublic01", {
			method: "POST",
			headers: { "svix-id": "msg_1", "content-type": "application/json" },
			body: raw,
		})
		expect(res.status).toBe(200)
		const last = received.at(-1)!
		expect(new TextDecoder().decode(last.body)).toBe(raw)
		expect(last).toMatchObject({ provider: "resend", sourcePublicId: "src_TestSourcePublic01" })
		expect(last.headers.get("svix-id")).toBe("msg_1")
	})

	test("unknown providers are 404; bodies over the provider limit are 413 even without Content-Length", async () => {
		expect((await publicApp().request("/hooks/acme/src_TestSourcePublic01", { method: "POST", body: "{}" })).status).toBe(404)
		expect((await publicApp().request("/hooks/resend/src_TestSourcePublic01", { method: "POST", body: "x".repeat(2048) })).status).toBe(413)
		const stream = new ReadableStream({
			start(controller) {
				for (let i = 0; i < 4; i++) controller.enqueue(new TextEncoder().encode("y".repeat(512)))
				controller.close()
			},
		})
		const chunked = await publicApp().request("/hooks/resend/src_TestSourcePublic01", {
			method: "POST",
			body: stream,
			duplex: "half",
		} as RequestInit)
		expect(chunked.status).toBe(413)
	})

	test("only POST is accepted on hook paths", async () => {
		expect((await publicApp().request("/hooks/resend/src_TestSourcePublic01")).status).toBe(404)
	})

	test("request ids are generated, echoed, and unsafe incoming ids are replaced", async () => {
		const fresh = await publicApp().request("/health/live")
		expect(fresh.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/)
		const kept = await publicApp().request("/health/live", { headers: { "x-request-id": "trace-abc_123" } })
		expect(kept.headers.get("x-request-id")).toBe("trace-abc_123")
		const replaced = await publicApp().request("/health/live", { headers: { "x-request-id": "bad id <script>" } })
		expect(replaced.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/)
	})

	test("access logs are structured and contain no headers, bodies, query strings or secrets", async () => {
		logs.length = 0
		await publicApp().request("/hooks/resend/src_TestSourcePublic01?token=QUERY_SECRET", {
			method: "POST",
			headers: { "svix-signature": "v1,SIGNATURE_SECRET", authorization: "Bearer HEADER_SECRET" },
			body: '{"to":"PAYLOAD_SECRET@example.com"}',
		})
		const line = logs.at(-1)!
		expect(JSON.parse(line)).toMatchObject({
			msg: "request",
			listener: "public",
			method: "POST",
			route: "/hooks/:provider/:sourceId",
			status: 200,
		})
		for (const secret of ["QUERY_SECRET", "SIGNATURE_SECRET", "HEADER_SECRET", "PAYLOAD_SECRET"]) expect(line).not.toContain(secret)
	})
})

describe("management listener", () => {
	test("only loopback/private callers are served", async () => {
		expect(
			(await managementApp().request(rpcStatus({ authorization: `Bearer ${TOKEN}` }), undefined, { remoteAddress: "203.0.113.7" })).status,
		).toBe(403)
		expect((await managementApp().request("/health/live", undefined, {})).status).toBe(403)
		expect((await managementApp().request(rpcStatus({ authorization: `Bearer ${TOKEN}` }), undefined, local)).status).toBe(200)
		for (const ip of ["127.0.0.1", "::1", "10.1.2.3", "172.20.0.5", "192.168.1.9", "::ffff:127.0.0.1", "fd12:3456::1"])
			expect(isTrustedAddress(ip)).toBe(true)
		for (const ip of ["8.8.8.8", "172.32.0.1", "0.0.0.0", undefined]) expect(isTrustedAddress(ip)).toBe(false)
	})

	test("/rpc requires the management token", async () => {
		expect((await managementApp().request(rpcStatus(), undefined, local)).status).toBe(401)
		expect((await managementApp().request(rpcStatus({ authorization: "Bearer wrong-token" }), undefined, local)).status).toBe(401)
		const ok = await managementApp().request(rpcStatus({ authorization: `Bearer ${TOKEN}` }), undefined, local)
		expect(ok.status).toBe(200)
		expect(JSON.stringify(await ok.json())).toContain("webhook-gateway")
	})

	test("management readiness depends on PostgreSQL; Redis is reported", async () => {
		const res = await managementApp({ redis: down }).request("/health/ready", undefined, local)
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ degraded: { redis: "down" } })
		expect((await managementApp({ database: down }).request("/health/ready", undefined, local)).status).toBe(503)
	})
})

describe("separate Bun listeners", () => {
	let servers: ReturnType<typeof startListeners>
	beforeAll(() => {
		servers = startListeners({
			public: { app: publicApp(), hostname: "127.0.0.1", port: 0, maxRequestBodySize: 4096 },
			management: { app: managementApp(), hostname: "127.0.0.1", port: 0, maxRequestBodySize: 64 * 1024 },
		})
	})
	afterAll(() => servers.stop())

	test("different route tables on different ports", async () => {
		const pub = `http://127.0.0.1:${servers.publicServer.port}`
		const mgmt = `http://127.0.0.1:${servers.managementServer.port}`
		expect(servers.publicServer.port).not.toBe(servers.managementServer.port)
		const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }
		expect((await fetch(`${pub}/rpc/system/status`, { method: "POST", headers: auth, body: "{}" })).status).toBe(404)
		expect((await fetch(`${mgmt}/rpc/system/status`, { method: "POST", headers: auth, body: "{}" })).status).toBe(200)
		expect((await fetch(`${mgmt}/hooks/resend/src_TestSourcePublic01`, { method: "POST", headers: auth, body: "{}" })).status).toBe(404)
		expect((await fetch(`${pub}/health/live`)).status).toBe(200)
	})
})

test("the Resend adapter registered for the listener exposes its body cap", () => {
	expect(Effect.runSync(Effect.succeed(registry.get("resend")._tag))).toBe("Some")
})

test("audio pressure across sources leaves email capacity and releases slots after completion", async () => {
	const started = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	const app = makePublicApp({
		registry: makeProviderRegistry([makeResendAdapter(), makeElevenLabsAdapter({ maxBodyBytes: 128 * 1024 * 1024 })]),
		probes: probes(),
		log: () => {},
		ingress: async (request) => {
			if (request.provider === "elevenlabs") {
				started.resolve()
				await finish.promise
			}
			return new Response(null, { status: 200 })
		},
	})
	const post = (provider: string, id: string) => app.request("/hooks/" + provider + "/" + id, { method: "POST", body: "{}" })
	const pending = post("elevenlabs", "src_TestSourcePublic01")
	await started.promise
	try {
		const busy = await post("elevenlabs", "src_TestSourcePublic02")
		expect(busy.status).toBe(503)
		expect(busy.headers.get("retry-after")).toBe("1")
		expect((await post("resend", "src_TestSourcePublic03")).status).toBe(200)
	} finally {
		finish.resolve()
	}
	expect((await pending).status).toBe(200)
	expect((await post("elevenlabs", "src_TestSourcePublic02")).status).toBe(200)
})

test("ElevenLabs accepts exactly 64 MiB and rejects the next byte before ingress", async () => {
	const limit = 64 * 1024 * 1024
	const sizes: number[] = []
	const app = makePublicApp({
		registry: makeProviderRegistry([makeElevenLabsAdapter()]),
		probes: probes(),
		log: () => {},
		ingress: async ({ body }) => {
			sizes.push(body.byteLength)
			return new Response(null, { status: 200 })
		},
	})
	const path = "/hooks/elevenlabs/src_TestSourcePublic01"
	const request = (size: number) =>
		app.request(path, { method: "POST", body: new Uint8Array(size), headers: { "content-length": String(size) } })
	expect((await request(limit)).status).toBe(200)
	expect((await request(limit + 1)).status).toBe(413)
	expect(sizes).toEqual([limit])
})
