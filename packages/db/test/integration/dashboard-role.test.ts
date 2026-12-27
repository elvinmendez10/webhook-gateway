/**
 * infra/dashboard-grants.sql: the hosted dashboard's role can run every dashboard query and "Connect project",
 * but cannot read payloads, delivery bodies, payload blobs or credentials, and cannot delete or rewrite state.
 */
import { SQL } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect } from "effect"
import { createFreshDatabase } from "@webhook-gateway/testing"
import { connectProject } from "../../src/connect.ts"
import { makeDashboardQueries } from "../../src/dashboard.ts"
import { runMigrations } from "../../src/migrations.ts"
import { createSource, ensureOrganization, ensureProviderAccount } from "../../src/sources.ts"

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let owner: SQL
let dashboard: SQL
let sourcePublicId: string
const password = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex")

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await Effect.runPromise(runMigrations(fresh.url))
	owner = new SQL(fresh.url, { max: 2 })
	// Roles are cluster-wide; the grants are per database.
	const [exists] = await owner`select 1 from pg_roles where rolname = 'gateway_dashboard'`
	await owner.unsafe(`${exists ? "alter" : "create"} role gateway_dashboard with login password '${password}'`)
	// The grants file has its own BEGIN/COMMIT, which Bun only runs on a single-connection client.
	const single = new SQL(fresh.url, { max: 1 })
	await single.unsafe(await Bun.file(new URL("../../../../infra/dashboard-grants.sql", import.meta.url)).text())
	await single.close()
	const db = drizzle({ client: owner })
	const orgId = await Effect.runPromise(ensureOrganization(db, "Dash Org"))
	const accountId = await Effect.runPromise(
		ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: "dash" }),
	)
	sourcePublicId = (
		await Effect.runPromise(createSource(db, { providerAccountId: accountId, secretRef: "resend/prod/dash", actor: "test" }))
	).publicId
	const url = new URL(fresh.url)
	url.username = "gateway_dashboard"
	url.password = password
	dashboard = new SQL(url.toString(), { max: 2 })
})
afterAll(async () => {
	await dashboard?.close()
	await owner?.close()
	await fresh?.drop()
})

describe("gateway_dashboard role", () => {
	test("runs every dashboard query", async () => {
		const q = makeDashboardQueries(drizzle({ client: dashboard }))
		const results = await Promise.all(
			[q.overview(), q.projects(), q.sources(), q.events({}), q.deliveries({}), q.audit()].map((effect) =>
				Effect.runPromise(Effect.result(effect as Effect.Effect<unknown, unknown>)),
			),
		)
		expect(results.map((r) => r._tag)).toEqual(results.map(() => "Success"))
	})

	test("connects a project, audited", async () => {
		const result = await Effect.runPromise(
			connectProject(drizzle({ client: dashboard }), {
				org: "Dash Org",
				environment: "production",
				app: "dash-app",
				sourcePublicId,
				url: "https://dash.example.com/hook",
				approvedHost: "dash.example.com",
				secretRef: "subscriptions/production/dash-app/main",
				eventTypes: ["com.resend.email.delivered"],
				actor: "dashboard:test",
			}),
		)
		expect(result._tag).toBe("Connected")
		expect((await owner`select count(*)::int as n from audit_log where actor = 'dashboard:test'`)[0].n).toBeGreaterThan(0)
	})

	test("cannot read payloads, bodies or credentials, and cannot delete or rewrite state", async () => {
		const statements = [
			"select raw_payload from events",
			"select payload_ref from events",
			"select body from deliveries",
			"select * from payload_blobs",
			"select * from app_credentials",
			"select * from send_intents",
			"delete from audit_log",
			"update applications set status = 'disabled'",
			"update subscriptions set enabled = false",
			"create table dash_probe (a int)",
		]
		const outcomes = await Promise.allSettled(statements.map((statement) => dashboard.unsafe(statement)))
		expect(outcomes.map((o) => o.status)).toEqual(statements.map(() => "rejected"))
	})
})
