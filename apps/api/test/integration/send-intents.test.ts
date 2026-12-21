/**
 * WG-016 acceptance through the public listener's /v1 app API against a fresh database and a mock Resend:
 * duplicate intent returns existing identity; webhook-before/after send response routes to exactly one
 * owner; spoofed tags never grant access; uncertain sends are retried with the same Idempotency-Key;
 * batches bind each email separately.
 */
import { SQL } from "bun"
import type { Server } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect } from "effect"
import { makeProviderRegistry, makeTokenIssuer, resolveOwnership } from "@webhook-gateway/core"
import {
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	issueAppKey,
	makeOwnershipStore,
	revokeAppKey,
	runMigrations,
	setAccountApiKeyRef,
} from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { createFreshDatabase } from "@webhook-gateway/testing"
import { makeAppApi, makePublicApp } from "../../src/index.ts"

interface ResendCall {
	path: string
	idempotencyKey: string | null
	authorization: string | null
	body: unknown
}
const resendCalls: ResendCall[] = []
let resendMode: "ok" | "fail_once" | "reject" = "ok"
let failedOnce = false
let mockResend: Server<undefined>

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
let db: ReturnType<typeof drizzle>
let appKey: string
let otherAppKey: string
let stagingKey: string
let accountId: string
let appId: string
const issuer = await Effect.runPromise(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32))))

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)

const publicApp = () =>
	makePublicApp({
		registry: makeProviderRegistry([makeResendAdapter()]),
		probes: { database: async () => "up", payloadStore: async () => "up", redis: async () => "up" },
		log: () => {},
		ingress: async () => new Response(null, { status: 503 }),
		appApi: makeAppApi({
			db,
			issuer,
			resolveSecret: async (ref) => (ref === "resend/team/api-key" ? ["re_test_key_value"] : []),
			resendBaseUrl: `http://127.0.0.1:${mockResend.port}`,
		}),
	})
const call = (path: string, body: unknown, key = appKey) =>
	publicApp().request(path, {
		method: "POST",
		headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	})
// oxlint-disable-next-line typescript/no-explicit-any -- test JSON bodies
type Json = Record<string, any>
const jsonOf = async (response: Response): Promise<Json> => (await response.json()) as Json
const email = (tags?: Array<{ name: string; value: string }>) => ({
	from: "App <noreply@acme.dev>",
	to: ["user@example.com"],
	subject: "Hi",
	html: "<p>hi</p>",
	...(tags ? { tags } : {}),
})

beforeAll(async () => {
	let nextId = 1
	mockResend = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url)
			const body = await request.json()
			resendCalls.push({
				path: url.pathname,
				idempotencyKey: request.headers.get("idempotency-key"),
				authorization: request.headers.get("authorization"),
				body,
			})
			if (resendMode === "reject") return Response.json({ name: "validation_error", message: "bad" }, { status: 422 })
			if (resendMode === "fail_once" && !failedOnce) {
				failedOnce = true
				return Response.json({ name: "internal_server_error" }, { status: 500 })
			}
			if (url.pathname === "/emails/batch") return Response.json({ data: (body as unknown[]).map(() => ({ id: `em_batch_${nextId++}` })) })
			// Same Idempotency-Key → same id (like Resend).
			const prior = resendCalls.find((c) => c.idempotencyKey === request.headers.get("idempotency-key") && c !== resendCalls.at(-1))
			return Response.json({ id: prior ? `em_${prior.idempotencyKey}` : `em_${request.headers.get("idempotency-key")}` })
		},
	})
	fresh = await createFreshDatabase()
	await Effect.runPromise(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 10 })
	db = drizzle({ client: sql })
	const orgId = await run(ensureOrganization(db, "Acme"))
	appId = await run(ensureApplication(db, { orgId, environment: "production", slug: "agt-engine" }))
	const otherApp = await run(ensureApplication(db, { orgId, environment: "production", slug: "qalitycs" }))
	const stagingApp = await run(ensureApplication(db, { orgId, environment: "staging", slug: "agt-engine" }))
	accountId = await run(ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: "team" }))
	await run(setAccountApiKeyRef(db, { accountId, apiKeyRef: "resend/team/api-key", actor: "t" }))
	appKey = (await run(issueAppKey(db, { appId, actor: "t" }))).key
	otherAppKey = (await run(issueAppKey(db, { appId: otherApp, actor: "t" }))).key
	stagingKey = (await run(issueAppKey(db, { appId: stagingApp, actor: "t" }))).key
})

afterAll(async () => {
	mockResend?.stop(true)
	await sql?.close()
	await fresh?.drop()
})

describe("authentication", () => {
	test("a suspended app cannot use an otherwise valid API key", async () => {
		await sql`update applications set status='suspended' where id=${appId}`
		try {
			expect((await call("/v1/send-intents", { provider: "resend", idempotencyKey: "suspended" })).status).toBe(401)
		} finally {
			await sql`update applications set status='active' where id=${appId}`
		}
	})
	test("app keys are required, verified, and revocable; only the digest is stored", async () => {
		expect((await call("/v1/send-intents", { provider: "resend", idempotencyKey: "k" }, "")).status).toBe(401)
		expect(
			(await call("/v1/send-intents", { provider: "resend", idempotencyKey: "k" }, "gwk_AAAAAAAAAAAA_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"))
				.status,
		).toBe(401)
		const temp = await Effect.runPromise(issueAppKey(db, { appId, actor: "t" }))
		expect((await call("/v1/send-intents", { provider: "resend", idempotencyKey: "auth-1" }, temp.key)).status).toBe(201)
		await Effect.runPromise(revokeAppKey(db, { credentialId: temp.credentialId, actor: "t" }))
		expect((await call("/v1/send-intents", { provider: "resend", idempotencyKey: "auth-2" }, temp.key)).status).toBe(401)
		const [row] = await sql`select key_digest from app_credentials where id = ${temp.credentialId}`
		expect(row.key_digest).not.toContain(temp.key.split("_")[2]!)
	})

	test("an app can only use provider accounts of its own organization and environment", async () => {
		expect(await (await call("/v1/send-intents", { provider: "resend", idempotencyKey: "env-1" }, stagingKey)).json()).toEqual({
			error: "account_not_found",
		})
	})
})

describe("send intents", () => {
	test("a duplicate intent returns the existing identity and token; other apps get their own", async () => {
		const first = await call("/v1/send-intents", { provider: "resend", idempotencyKey: "order-42" })
		const again = await call("/v1/send-intents", { provider: "resend", idempotencyKey: "order-42" })
		const other = await call("/v1/send-intents", { provider: "resend", idempotencyKey: "order-42" }, otherAppKey)
		expect([first.status, again.status, other.status]).toEqual([201, 200, 201])
		const [a, b, c] = [await jsonOf(first), await jsonOf(again), await jsonOf(other)]
		expect(b).toEqual(a)
		expect(a.tag).toEqual({ name: "gw_ct", value: a.correlationToken })
		expect(c.intentId).not.toBe(a.intentId)
	})

	test("malformed requests are rejected", async () => {
		expect((await call("/v1/send-intents", { provider: "resend", idempotencyKey: "has spaces" })).status).toBe(400)
		expect((await call("/v1/send-intents", { provider: "elevenlabs", idempotencyKey: "x" })).status).toBe(400)
	})
})

describe("sending wrapper", () => {
	test("sends with the server-issued tag and an Idempotency-Key, then binds the email to the app (trusted)", async () => {
		const res = await call("/v1/resend/emails", { idempotencyKey: "welcome-1", email: email([{ name: "category", value: "welcome" }]) })
		expect(res.status).toBe(200)
		const body = await jsonOf(res)
		const sent = resendCalls.at(-1)!
		expect(sent.path).toBe("/emails")
		expect(sent.idempotencyKey).toBe(`gw-intent/${body.intentId}`)
		expect(sent.authorization).toBe("Bearer re_test_key_value")
		const tags = (sent.body as { tags: Array<{ name: string; value: string }> }).tags
		expect(tags.map((t) => t.name)).toEqual(["category", "gw_ct"])
		expect((sent.body as { html: string }).html).toBe("<p>hi</p>")
		// A later webhook for this email (even without the tag) resolves to exactly this app.
		const resolution = await Effect.runPromise(
			resolveOwnership(makeOwnershipStore(db), issuer, {
				accountId,
				hints: [{ kind: "provider_resource", resourceKind: "email", externalId: body.emailId }],
				now: new Date(),
			}),
		)
		expect(resolution).toEqual({ _tag: "Owned", owners: [{ appId, environment: "production" }], via: "resource_binding" })
		// Repeating the same request does not send again.
		const before = resendCalls.length
		expect(
			await (
				await call("/v1/resend/emails", { idempotencyKey: "welcome-1", email: email([{ name: "category", value: "welcome" }]) })
			).json(),
		).toMatchObject({
			status: "already_sent",
			emailId: body.emailId,
		})
		expect(resendCalls.length).toBe(before)
	})

	test("callers cannot set reserved gw_ tags (nothing is sent)", async () => {
		const before = resendCalls.length
		const res = await call("/v1/resend/emails", { idempotencyKey: "spoof-1", email: email([{ name: "gw_ct", value: "gwt_forged" }]) })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ error: "invalid_tags", reason: "reserved_tag" })
		expect(resendCalls.length).toBe(before)
	})

	test("an uncertain send is retried with the same Idempotency-Key and the same body, binding once", async () => {
		resendMode = "fail_once"
		const first = await call("/v1/resend/emails", { idempotencyKey: "uncertain-1", email: email() })
		expect(first.status).toBe(502)
		expect(await first.json()).toMatchObject({ error: "send_uncertain" })
		const retry = await call("/v1/resend/emails", { idempotencyKey: "uncertain-1", email: email() })
		expect(retry.status).toBe(200)
		const [a, b] = resendCalls.slice(-2)
		expect(a!.idempotencyKey).toBe(b!.idempotencyKey)
		expect(JSON.stringify(a!.body)).toBe(JSON.stringify(b!.body))
		const { intentId } = await jsonOf(retry)
		const [bindings] = await sql`select count(*)::int as n from resource_ownership where send_intent_id = ${intentId}`
		expect(bindings.n).toBe(1)
		resendMode = "ok"
	})

	test("provider rejections mark the intent failed without binding", async () => {
		resendMode = "reject"
		const res = await call("/v1/resend/emails", { idempotencyKey: "reject-1", email: email() })
		expect(res.status).toBe(422)
		expect(await res.json()).toEqual({ error: "rejected_by_provider", providerError: "validation_error" })
		resendMode = "ok"
		expect((await call("/v1/resend/emails", { idempotencyKey: "reject-1", email: email() })).status).toBe(422)
	})

	test("batches send once with one key and bind every email to its own intent", async () => {
		const res = await call("/v1/resend/emails/batch", { idempotencyKey: "digest-7", emails: [email(), email(), email()] })
		expect(res.status).toBe(200)
		const body = (await res.json()) as { items: Array<{ intentId: string; emailId: string }> }
		expect(body.items).toHaveLength(3)
		const sent = resendCalls.at(-1)!
		expect(sent.path).toBe("/emails/batch")
		expect(sent.idempotencyKey).toBe(`gw-batch/${appId}/digest-7`)
		const tokens = (sent.body as Array<{ tags: Array<{ name: string; value: string }> }>).map(
			(e) => e.tags.find((t) => t.name === "gw_ct")!.value,
		)
		expect(new Set(tokens).size).toBe(3)
		const [bound] =
			await sql`select count(*)::int as n from send_intents where state = 'bound' and provider_email_id = any(${body.items.map((i) => i.emailId)})`
		expect(bound.n).toBe(3)
	})
})
