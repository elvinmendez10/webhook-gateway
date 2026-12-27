/**
 * WG-041 dashboard procedures against PostgreSQL: authenticated, read-only, metadata only. A marker placed in
 * an event payload must never appear in any dashboard response.
 */
import { SQL } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect } from "effect"
import type { ExternalKey } from "@webhook-gateway/contracts"
import {
	acceptEvent,
	createDestination,
	createSource,
	createSubscription,
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	importPayloadKeys,
	connectProject,
	makeDashboardQueries,
	makePayloadStore,
	runMigrations,
} from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { createFreshDatabase, emailEvent } from "@webhook-gateway/testing"
import { makeManagementApp } from "../../src/management-app.ts"

const TOKEN = "dashboard-test-token"
const MARKER = "PAYLOAD-MARKER-do-not-leak"
const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)
const local = { remoteAddress: "127.0.0.1" }

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
let payloadDir: string
let app: ReturnType<typeof makeManagementApp>
let sourcePublicId: string

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await run(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 5 })
	const db = drizzle({ client: sql })
	payloadDir = await mkdtemp(join(tmpdir(), "wg041-"))
	const payloads = makePayloadStore({
		keys: await importPayloadKeys([`k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`]),
		directory: payloadDir,
		minFreeBytes: 0,
	})
	const orgId = await run(ensureOrganization(db, "Acme"))
	const appId = await run(ensureApplication(db, { orgId, environment: "production", slug: "agt-engine" }))
	const accountId = await run(
		ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: "team" }),
	)
	const source = await run(createSource(db, { providerAccountId: accountId, secretRef: "resend/prod/webhook", actor: "t" }))
	sourcePublicId = source.publicId
	const destination = await run(createDestination(db, { appId, approvedHost: "hooks.agt.example", actor: "t" }))
	await run(
		createSubscription(db, {
			appId,
			sourceId: source.id,
			destinationId: destination,
			url: "https://hooks.agt.example/hook",
			secretRef: "subscriptions/production/agt-engine/main",
			filter: { eventTypes: ["com.resend.email.delivered"], where: [] },
			actor: "t",
		}),
	)
	const adapter = makeResendAdapter()
	const body = new TextEncoder().encode(emailEvent("email.delivered").replace("Sending this example", MARKER))
	const verified = { externalKey: "msg_dash_1" as ExternalKey, signedAt: new Date(), body }
	await run(
		acceptEvent(db, {
			source,
			verified,
			outcome: await run(adapter.normalize(verified, source)),
			receivedAt: new Date(),
			rawDigest: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
			payload: await run(payloads.put(body, { scope: `${source.id}:msg_dash_1` })),
		}),
	)
	app = makeManagementApp({
		environment: "production",
		providers: ["resend"],
		publicBaseUrl: "https://hooks.example.com",
		tokens: async () => [TOKEN],
		probes: { database: async () => "up", redis: async () => "up" },
		dashboard: makeDashboardQueries(db),
		operations: {
			connect: (input) => connectProject(db, input),
			secretConfigured: async (ref) => ref === "subscriptions/production/billing/main",
		},
		log: () => {},
	})
})

afterAll(async () => {
	await sql?.close()
	await fresh?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

/** `token: null` sends no Authorization header at all. */
const rpc = async (path: string, input: unknown = undefined, token: string | null = TOKEN) => {
	const response = await app.request(
		`/rpc/dashboard/${path}`,
		{
			method: "POST",
			headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
			body: JSON.stringify(input === undefined ? {} : { json: input }),
		},
		local,
	)
	const text = await response.text()
	return { status: response.status, text, json: text ? (JSON.parse(text) as { json: unknown }).json : undefined }
}

describe("WG-041 dashboard procedures", () => {
	test("every procedure requires the management token", async () => {
		for (const path of ["overview", "projects", "sources", "events", "deliveries", "audit"]) {
			expect((await rpc(path, undefined, null)).status).toBe(401)
			expect((await rpc(path, undefined, "wrong")).status).toBe(401)
		}
	})

	test("overview, projects, sources and events describe the connected projects", async () => {
		const overview = (await rpc("overview")).json as {
			applications: number
			activeSubscriptions: number
			windowHours: number
			bucket: string
			series: unknown[]
			events: unknown[]
			lastEventAt: string | null
		}
		expect(overview).toMatchObject({ applications: 1, activeSubscriptions: 1, windowHours: 24, bucket: "hour", deliveringApplications: 1 })
		expect(overview.series).toHaveLength(24)
		expect(overview.lastEventAt).not.toBeNull()
		for (const [windowHours, buckets] of [
			[168, 7],
			[720, 30],
		] as const) {
			const wide = (await rpc("overview", { windowHours })).json as { bucket: string; series: unknown[]; windowHours: number }
			expect(wide).toMatchObject({ bucket: "day", windowHours })
			expect(wide.series).toHaveLength(buckets)
		}
		expect((await rpc("overview", { windowHours: 5 })).status).toBe(400)
		const [project] = (await rpc("projects")).json as Array<Record<string, unknown>>
		expect(project).toMatchObject({
			slug: "agt-engine",
			organization: "Acme",
			environment: "production",
			activeSubscriptions: 1,
			destinations: [{ host: "hooks.agt.example", breaker: "closed", maxConcurrency: 3, ratePerSecond: 5 }],
			subscriptionList: [
				{ provider: "resend", url: "https://hooks.agt.example/hook", enabled: true, eventTypes: ["com.resend.email.delivered"] },
			],
		})
		const [source] = (await rpc("sources")).json as Array<Record<string, unknown>>
		expect(source).toMatchObject({ provider: "resend", account: "team", events24h: 1, subscribers: 1 })
		const events = (await rpc("events", { provider: "resend" })).json as Array<Record<string, unknown>>
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({ type: "com.resend.email.delivered", state: "pending" })
		expect((await rpc("events", { state: "quarantined" })).json).toEqual([])
	})

	test("system status tells the dashboard the public ingress origin", async () => {
		const response = await app.request(
			"/rpc/system/status",
			{ method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: "{}" },
			local,
		)
		const { json } = (await response.json()) as { json: Record<string, unknown> }
		expect(json).toMatchObject({ environment: "production", publicBaseUrl: "https://hooks.example.com" })
	})

	test("invalid filters are rejected before any query runs", async () => {
		expect((await rpc("events", { state: "routed' or 1=1 --" })).status).toBe(400)
		expect((await rpc("deliveries", { appId: "not-a-uuid" })).status).toBe(400)
		expect((await rpc("attempts", {})).status).toBe(400)
	})

	test("no response ever contains payload content or secret references' values", async () => {
		const bodies = await Promise.all(["overview", "projects", "sources", "events", "deliveries", "audit"].map((p) => rpc(p)))
		for (const { status, text } of bodies) {
			expect(status).toBe(200)
			expect(text).not.toContain(MARKER)
			expect(text).not.toContain("delivered@resend.dev")
		}
	})
})

const connect = async (input: Record<string, unknown>, token: string | null = TOKEN) => {
	const response = await app.request(
		"/rpc/projects/connect",
		{
			method: "POST",
			headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
			body: JSON.stringify({ json: input }),
		},
		local,
	)
	const text = await response.text()
	return { status: response.status, json: text ? (JSON.parse(text) as { json: Record<string, unknown> }).json : undefined }
}

const billing = () => ({
	org: "Acme",
	app: "billing",
	source: sourcePublicId,
	url: "https://billing.acme.example/webhooks/gateway",
	approvedHost: "billing.acme.example",
	secretRef: "subscriptions/production/billing/main",
	eventTypes: ["com.resend.email.delivered", "com.resend.email.bounced"],
	actor: "elvin",
})
const reason = async (patch: Record<string, unknown>) => (await connect({ ...billing(), ...patch })).json?.reason

describe("WG-041 Connect project (the gw:subscribe command as a procedure)", () => {
	test("creates the project, destination and subscription in one audited step", async () => {
		const result = await connect(billing())
		expect(result.status).toBe(200)
		expect(result.json).toMatchObject({
			_tag: "Connected",
			secretVariable: "SECRET_SUBSCRIPTIONS_PRODUCTION_BILLING_MAIN",
			secretConfigured: true,
		})
		const projects = (await rpc("projects")).json as Array<{ slug: string; subscriptionList: Array<{ url: string; eventTypes: string[] }> }>
		const project = projects.find((p) => p.slug === "billing")
		expect(project?.subscriptionList).toEqual([
			expect.objectContaining({
				url: "https://billing.acme.example/webhooks/gateway",
				eventTypes: ["com.resend.email.delivered", "com.resend.email.bounced"],
			}),
		])
		const [audit] = await sql`select actor from audit_log where action = 'subscription.create' order by id desc limit 1`
		expect(audit.actor).toBe("dashboard:elvin")
	})

	test("the same safety rules as the CLI reject bad requests with a reason", async () => {
		expect(await reason({})).toBe("secret_ref_in_use")
		expect(await reason({ secretRef: "subscriptions/production/billing/second" })).toBe("duplicate_target")
		expect(await reason({ url: "http://billing.acme.example/hook", secretRef: "subscriptions/production/billing/x" })).toBe("invalid_url")
		expect(await reason({ approvedHost: "evil.example", secretRef: "subscriptions/production/billing/y" })).toBe("invalid_url")
		expect(await reason({ eventTypes: ["com.elevenlabs.post_call_audio"], secretRef: "subscriptions/production/billing/z" })).toBe(
			"invalid_event_types",
		)
		expect(await reason({ secretRef: "subscriptions/staging/billing/main" })).toBe("invalid_secret_ref")
		expect(await reason({ org: "Other", app: "x", secretRef: "subscriptions/production/x/main" })).toBe("scope_mismatch")
	})

	test("requires the management token and valid input", async () => {
		expect((await connect(billing(), null)).status).toBe(401)
		expect((await connect({ ...billing(), eventTypes: "all" })).status).toBe(400)
		const status = await app.request(
			"/rpc/projects/secretStatus",
			{
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
				body: JSON.stringify({ json: { secretRef: "subscriptions/production/billing/main" } }),
			},
			local,
		)
		expect(((await status.json()) as { json: unknown }).json).toEqual({
			secretRef: "subscriptions/production/billing/main",
			configured: true,
		})
	})
})
