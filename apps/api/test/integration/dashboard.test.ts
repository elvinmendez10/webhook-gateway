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
		tokens: async () => [TOKEN],
		probes: { database: async () => "up", redis: async () => "up" },
		dashboard: makeDashboardQueries(db),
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
			hourly: unknown[]
			events24h: unknown[]
		}
		expect(overview).toMatchObject({ applications: 1, activeSubscriptions: 1 })
		expect(overview.hourly).toHaveLength(24)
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
