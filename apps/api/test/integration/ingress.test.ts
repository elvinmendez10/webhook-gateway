/**
 * WG-013 acceptance against a fresh PostgreSQL database, end to end through the public listener:
 * valid signed requests are stored and get 200; modified bodies get 401; dependency failures get 503;
 * nothing downstream is contacted during ingress; logs contain neither payload nor secrets.
 * Also WG-008: a URL of one provider cannot authenticate a source of another provider.
 */
import { createHmac } from "node:crypto"
import { makeElevenLabsAdapter } from "@webhook-gateway/provider-elevenlabs"
import { sandboxOrigin } from "../../src/sandbox.ts"
import { SQL } from "bun"
import { mkdtemp, rm, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Layer, ManagedRuntime } from "effect"
import { InvalidSignature, type ExternalKey, type ProviderAdapter, type ProviderName, type SourceRecord } from "@webhook-gateway/contracts"
import { makeProviderRegistry, type SecretStore } from "@webhook-gateway/core"
import { memorySecretStoreLayer } from "@webhook-gateway/core/testing"
import {
	createSource,
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	makePayloadStore,
	importPayloadKeys,
	runMigrations,
	setSourceStatus,
} from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { createFreshDatabase, emailEvent, signResend, testSecret } from "@webhook-gateway/testing"
import { makeIngressHandler, makeIngressLayer, makePublicApp, type IngressServices } from "../../src/index.ts"

const webhookSecret = testSecret()
const payloadKey = `k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`

/** A second provider that would accept anything: proves a resend source is never reachable through it. */
const permissiveOther: ProviderAdapter<SecretStore> = {
	provider: "permissive" as ProviderName,
	maxBodyBytes: 1024 * 1024,
	verify: (request) => Effect.succeed({ externalKey: "x" as ExternalKey, signedAt: undefined, body: request.body }),
	normalize: () => Effect.die("must not be reached"),
	ownershipHints: () => [],
}
const adapters = [makeResendAdapter(), makeElevenLabsAdapter(), permissiveOther]
const registry = makeProviderRegistry(adapters)

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
let payloadDir: string
let source: SourceRecord
let orphanSource: SourceRecord
let runtime: ManagedRuntime.ManagedRuntime<IngressServices, unknown>
const logs: string[] = []

const secretLayer = () =>
	memorySecretStoreLayer({ "el/test": ["el-secret"], "resend/test/webhook": [webhookSecret], "payloads/encryption-keys": [payloadKey] })
const appFor = (rt: ManagedRuntime.ManagedRuntime<IngressServices, unknown>, perSourceConcurrency?: number) =>
	makePublicApp({
		registry,
		probes: { database: async () => "up", payloadStore: async () => "up", redis: async () => "down" },
		log: (line) => logs.push(line),
		ingress: makeIngressHandler({
			runtime: rt,
			log: (line) => logs.push(line),
			...(perSourceConcurrency !== undefined ? { perSourceConcurrency } : {}),
		}),
	})

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await Effect.runPromise(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 5 })
	const db = drizzle({ client: sql })
	const orgId = await Effect.runPromise(ensureOrganization(db, "Acme"))
	await Effect.runPromise(ensureApplication(db, { orgId, environment: "production", slug: "agt-engine" }))
	const accountId = await Effect.runPromise(
		ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: "team-acme" }),
	)
	source = await Effect.runPromise(createSource(db, { providerAccountId: accountId, secretRef: "resend/test/webhook", actor: "test" }))
	orphanSource = await Effect.runPromise(
		createSource(db, { providerAccountId: accountId, secretRef: "resend/test/missing", actor: "test" }),
	)
	payloadDir = await mkdtemp(join(tmpdir(), "wg-ingress-"))
	runtime = ManagedRuntime.make(
		makeIngressLayer({
			databaseUrl: fresh.url,
			payloads: { directory: payloadDir, minFreeBytes: 0 },
			secretLayer: secretLayer(),
			adapters,
		}),
	)
})

afterAll(async () => {
	await runtime?.dispose()
	await sql?.close()
	await fresh?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

const post = (app: ReturnType<typeof appFor>, path: string, body: string, headers: Headers) =>
	app.request(path, { method: "POST", headers, body })
const signed = (body: string, id?: string) => signResend({ secret: webhookSecret, body, timestamp: new Date(), ...(id ? { id } : {}) })
const count = async (query: string, param: string) => (await sql.unsafe(query, [param]))[0].n as number

describe("ingress pipeline", () => {
	test("a valid signed event is durably stored (encrypted) with one work row, then answered 200", async () => {
		const body = emailEvent("email.delivered")
		const res = await post(appFor(runtime), `/hooks/resend/${source.publicId}`, body, signed(body, "msg_ok_1"))
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ status: "accepted" })
		const [event] = await sql`select id, event_type, routing_state, raw_payload from events where external_key = 'msg_ok_1'`
		expect(event).toMatchObject({ event_type: "com.resend.email.delivered", routing_state: "pending" })
		expect(new TextDecoder().decode(event.raw_payload)).not.toContain("delivered@resend.dev")
		expect(await count("select count(*)::int as n from outbox where entity_id = $1::uuid", event.id)).toBe(1)
		const stored = await Effect.runPromise(
			makePayloadStore({ keys: await importPayloadKeys([payloadKey]), directory: payloadDir }).get(
				{ _tag: "Inline", ciphertext: new Uint8Array(event.raw_payload) },
				{ scope: `${source.id}:msg_ok_1` },
			),
		)
		expect(new TextDecoder().decode(stored)).toBe(body)
	})

	test("provider retries of the same message are acknowledged without a second event", async () => {
		const body = emailEvent("email.opened")
		const app = appFor(runtime)
		const first = await post(app, `/hooks/resend/${source.publicId}`, body, signed(body, "msg_retry"))
		const again = await post(app, `/hooks/resend/${source.publicId}`, body, signed(body, "msg_retry"))
		expect([first.status, again.status]).toEqual([200, 200])
		expect(await again.json()).toEqual({ status: "duplicate" })
		expect(await count("select count(*)::int as n from events where external_key = $1", "msg_retry")).toBe(1)
	})

	test("modified bodies and missing signatures get 401 and store nothing", async () => {
		const body = emailEvent("email.sent")
		const headers = signed(body, "msg_tampered")
		expect((await post(appFor(runtime), `/hooks/resend/${source.publicId}`, body.replace("Sending", "Sending!"), headers)).status).toBe(401)
		expect(
			(await post(appFor(runtime), `/hooks/resend/${source.publicId}`, body, new Headers({ "content-type": "application/json" }))).status,
		).toBe(401)
		expect(await count("select count(*)::int as n from events where external_key = $1", "msg_tampered")).toBe(0)
	})

	test("unknown, disabled and cross-provider sources are 404", async () => {
		const body = emailEvent("email.sent")
		expect((await post(appFor(runtime), "/hooks/resend/src_UnknownSourceId000000", body, signed(body))).status).toBe(404)
		expect((await post(appFor(runtime), "/hooks/resend/not-a-public-id", body, signed(body))).status).toBe(404)
		// The permissive test adapter would accept anything, but a Resend source is not reachable through it.
		expect((await post(appFor(runtime), `/hooks/permissive/${source.publicId}`, body, signed(body))).status).toBe(404)
		const db = drizzle({ client: sql })
		const disabled = await Effect.runPromise(
			createSource(db, { providerAccountId: source.providerAccountId, secretRef: "resend/test/webhook", actor: "test" }),
		)
		await Effect.runPromise(setSourceStatus(db, { sourceId: disabled.id, status: "disabled", actor: "test" }))
		expect((await post(appFor(runtime), `/hooks/resend/${disabled.publicId}`, body, signed(body))).status).toBe(404)
	})

	test("authenticated unknown types are committed as quarantined, with no work row", async () => {
		const body = JSON.stringify({ type: "email.teleported", created_at: "2026-12-21T12:59:58.000Z", data: {} })
		const res = await post(appFor(runtime), `/hooks/resend/${source.publicId}`, body, signed(body, "msg_unknown"))
		expect(await res.json()).toEqual({ status: "quarantined" })
		const [event] = await sql`select id, routing_state from events where external_key = 'msg_unknown'`
		expect(event.routing_state).toBe("quarantined")
		expect(await count("select count(*)::int as n from outbox where entity_id = $1::uuid", event.id)).toBe(0)
	})

	test("dependency failures answer 503 and never acknowledge", async () => {
		const body = emailEvent("email.sent")
		// Missing source secret: availability problem, not a bad signature.
		expect((await post(appFor(runtime), `/hooks/resend/${orphanSource.publicId}`, body, signed(body))).status).toBe(503)

		// Payload write failure (e.g. disk full): no event row.
		const failingStorage = ManagedRuntime.make(
			makeIngressLayer({
				databaseUrl: fresh.url,
				payloads: { directory: payloadDir, inlineMaxBytes: 0, minFreeBytes: 0, writeFile: async () => Promise.reject(new Error("ENOSPC")) },
				secretLayer: secretLayer(),
				adapters,
			}),
		)
		const res = await post(appFor(failingStorage), `/hooks/resend/${source.publicId}`, body, signed(body, "msg_disk_full"))
		expect(res.status).toBe(503)
		expect(res.headers.get("retry-after")).toBe("5")
		expect(await count("select count(*)::int as n from events where external_key = $1", "msg_disk_full")).toBe(0)
		await failingStorage.dispose()

		// Database unreachable.
		const noDatabase = ManagedRuntime.make(
			makeIngressLayer({
				databaseUrl: "postgresql://gateway:x@127.0.0.1:1/none",
				payloads: { directory: payloadDir, minFreeBytes: 0 },
				secretLayer: secretLayer(),
				adapters,
			}),
		)
		expect((await post(appFor(noDatabase), `/hooks/resend/${source.publicId}`, body, signed(body))).status).toBe(503)
		await noDatabase.dispose()
	})

	test("per-source overload answers 503 with Retry-After", async () => {
		const body = emailEvent("email.sent")
		const res = await post(appFor(runtime, 0), `/hooks/resend/${source.publicId}`, body, signed(body))
		expect(res.status).toBe(503)
		expect(await res.json()).toEqual({ error: "overloaded" })
	})

	test("ElevenLabs verifies large audio before storage and deduplicates retries", async () => {
		const db = drizzle({ client: sql })
		const providerAccountId = await Effect.runPromise(
			ensureProviderAccount(db, { orgId: source.orgId, environment: "production", provider: "elevenlabs", externalAccountRef: "el" }),
		)
		const el = await Effect.runPromise(createSource(db, { providerAccountId, secretRef: "el/test", actor: "test" }))
		const path = "/hooks/elevenlabs/" + el.publicId
		const app = sandboxOrigin(appFor(runtime), "development", [source.publicId, el.publicId])
		const email = emailEvent("email.delivered")
		expect((await post(app, `/hooks/resend/${source.publicId}`, email, signed(email, "msg_sandbox"))).status).toBe(200)
		expect((await post(app, `/hooks/resend/${orphanSource.publicId}`, email, signed(email))).status).toBe(404)
		const t = Math.floor(Date.now() / 1000)
		const body = JSON.stringify({
			type: "post_call_audio",
			event_timestamp: t,
			data: { agent_id: "agent_1", conversation_id: "conv_1", full_audio: "YWJj".repeat(530000) },
		})
		const signature = createHmac("sha256", "el-secret")
			.update(t + "." + body)
			.digest("hex")
		const headers = new Headers({ "ElevenLabs-Signature": "t=" + t + ",v0=" + signature })
		expect((await post(app, path, body + " ", headers)).status).toBe(401)
		expect(await (await post(app, path, body, headers)).json()).toEqual({ status: "accepted" })
		expect(await (await post(app, path, body, headers)).json()).toEqual({ status: "duplicate" })
		const [row] = await sql`select raw_payload,payload_ref from events where source_id=${el.id}`
		expect(row.raw_payload).toBeNull()
		expect(row.payload_ref).toMatch(/^[a-f0-9]{40}$/)
		const files = (await readdir(payloadDir, { recursive: true })).filter((file) => file.endsWith(".bin"))
		expect(files).toHaveLength(1)
		expect(files[0]).toEndWith(row.payload_ref + ".bin")
	})
	test("logs never contain payload content or secrets", () => {
		const all = logs.join("\n")
		for (const secret of ["delivered@resend.dev", "Sending this example", webhookSecret.slice(6), payloadKey.slice(3)])
			expect(all).not.toContain(secret)
		expect(logs.some((line) => line.includes('"msg":"event committed"'))).toBe(true)
	})
})

test("InvalidSignature stays typed (never mistaken for success)", () => {
	expect(new InvalidSignature({ reason: "no_matching_signature" })._tag).toBe("InvalidSignature")
	expect(Layer.isLayer(secretLayer())).toBe(true)
})
