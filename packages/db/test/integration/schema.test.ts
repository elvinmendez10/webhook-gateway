/**
 * WG-007 acceptance (against a fresh PostgreSQL database):
 * - migrations work from a clean database (and re-running is a no-op; readiness reflects them);
 * - invalid cross-tenant references fail at DB level;
 * - concurrent inserts cannot produce two logical events or deliveries;
 * - referenced rows cannot be destructively deleted; state checks hold.
 */
import { SQL } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { checkSchemaReady, runMigrations } from "../../src/migrations.ts"
import { createFreshDatabase } from "@webhook-gateway/testing"

let db: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL

beforeAll(async () => {
	db = await createFreshDatabase()
	sql = new SQL(db.url, { max: 20 })
})

afterAll(async () => {
	await sql?.close()
	await db?.drop()
})

/** Runs a statement and returns the Postgres error code (or "ok"). */
const attempt = async (run: () => Promise<unknown>): Promise<string> => {
	try {
		await run()
		return "ok"
	} catch (error) {
		return String((error as { errno?: unknown; code?: unknown }).errno ?? (error as { code?: unknown }).code ?? "error")
	}
}
const FK_VIOLATION = "23503"
const UNIQUE_VIOLATION = "23505"
const CHECK_VIOLATION = "23514"

const hex64 = (seed: string) => new Bun.CryptoHasher("sha256").update(seed).digest("hex")

describe("migrations", () => {
	test("an empty database is not ready; migrations apply from clean; re-running is a no-op", async () => {
		expect(await Effect.runPromise(checkSchemaReady(sql))).toEqual({ ready: false, missing: 6 })
		expect(await Effect.runPromise(runMigrations(db.url))).toEqual({ applied: 6, total: 6 })
		expect(await Effect.runPromise(runMigrations(db.url))).toEqual({ applied: 0, total: 6 })
		expect(await Effect.runPromise(checkSchemaReady(sql))).toEqual({ ready: true })
		const tables = await sql`select count(*)::int as n from information_schema.tables where table_schema = 'public'`
		expect(tables[0].n).toBe(20)
	})
})

const pub = () => `src_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`

/** Two tenants (A, B), each with a production app, provider account and source. */
const seed = async () => {
	const ids = Object.fromEntries(
		[
			"orgA",
			"orgB",
			"appA",
			"appA2",
			"appB",
			"accA",
			"accB",
			"srcA",
			"srcB",
			"srcAStaging",
			"accAStaging",
			"destA",
			"destA2",
			"subA",
			"subA2",
			"verA",
			"verA2",
			"evtA",
		].map((k) => [k, crypto.randomUUID()]),
	)
	const env = "production"
	await sql`insert into organizations (id, name) values (${ids.orgA}, 'A'), (${ids.orgB}, 'B')`
	await sql`insert into applications (id, org_id, environment, slug) values
		(${ids.appA}, ${ids.orgA}, ${env}, 'agt-engine'), (${ids.appA2}, ${ids.orgA}, ${env}, 'qalitycs'), (${ids.appB}, ${ids.orgB}, ${env}, 'other-co')`
	await sql`insert into provider_accounts (id, org_id, environment, provider, external_account_ref) values
		(${ids.accA}, ${ids.orgA}, ${env}, 'resend', 'team-a'), (${ids.accB}, ${ids.orgB}, ${env}, 'resend', 'team-b'),
		(${ids.accAStaging}, ${ids.orgA}, 'staging', 'resend', 'team-a-staging')`
	await sql`insert into sources (id, provider_account_id, org_id, environment, public_id, secret_ref) values
		(${ids.srcA}, ${ids.accA}, ${ids.orgA}, ${env}, ${pub()}, 'resend/prod/a'),
		(${ids.srcB}, ${ids.accB}, ${ids.orgB}, ${env}, ${pub()}, 'resend/prod/b'),
		(${ids.srcAStaging}, ${ids.accAStaging}, ${ids.orgA}, 'staging', ${pub()}, 'resend/staging/a')`
	await sql`insert into destinations (id, org_id, environment, app_id, approved_host) values
		(${ids.destA}, ${ids.orgA}, ${env}, ${ids.appA}, 'hooks.agt.example'), (${ids.destA2}, ${ids.orgA}, ${env}, ${ids.appA2}, 'hooks.qa.example')`
	await sql`insert into subscriptions (id, app_id, org_id, environment, source_id) values
		(${ids.subA}, ${ids.appA}, ${ids.orgA}, ${env}, ${ids.srcA}), (${ids.subA2}, ${ids.appA2}, ${ids.orgA}, ${env}, ${ids.srcA})`
	await sql`insert into subscription_versions (id, subscription_id, app_id, revision, destination_id, url, secret_ref) values
		(${ids.verA}, ${ids.subA}, ${ids.appA}, 1, ${ids.destA}, 'https://hooks.agt.example/resend', 'sub/a'),
		(${ids.verA2}, ${ids.subA2}, ${ids.appA2}, 1, ${ids.destA2}, 'https://hooks.qa.example/resend', 'sub/a2')`
	await sql`update subscriptions set active_version_id = ${ids.verA} where id = ${ids.subA}`
	await sql`insert into events (id, source_id, provider_account_id, org_id, environment, external_key, native_type, event_type, raw_digest, raw_payload, schema_version)
		values (${ids.evtA}, ${ids.srcA}, ${ids.accA}, ${ids.orgA}, ${env}, 'msg_seed', 'email.delivered', 'com.resend.email.delivered', ${hex64("seed")}, ${new Uint8Array([123, 125])}, 1)`
	await sql`insert into event_grants (event_id, app_id, org_id, environment) values (${ids.evtA}, ${ids.appA}, ${ids.orgA}, ${env})`
	return ids as Record<string, string>
}

describe("tenant boundaries (DB-enforced)", () => {
	let ids: Record<string, string>
	beforeAll(async () => {
		ids = await seed()
	})

	test("a subscription cannot point an app at another tenant's source", async () => {
		expect(
			await attempt(
				() =>
					sql`insert into subscriptions (app_id, org_id, environment, source_id) values (${ids.appA}, ${ids.orgA}, 'production', ${ids.srcB})`,
			),
		).toBe(FK_VIOLATION)
	})

	test("a subscription cannot cross environments inside the same organization", async () => {
		expect(
			await attempt(
				() =>
					sql`insert into subscriptions (app_id, org_id, environment, source_id) values (${ids.appA}, ${ids.orgA}, 'production', ${ids.srcAStaging})`,
			),
		).toBe(FK_VIOLATION)
	})

	test("a source cannot claim another tenant's provider account", async () => {
		expect(
			await attempt(
				() =>
					sql`insert into sources (provider_account_id, org_id, environment, public_id, secret_ref) values (${ids.accB}, ${ids.orgA}, 'production', 'src_AAAAAAAAAAAAAAAAAAAA', 'x')`,
			),
		).toBe(FK_VIOLATION)
	})

	test("an event's provider account must match its source's account", async () => {
		expect(
			await attempt(
				() => sql`insert into events (source_id, provider_account_id, org_id, environment, external_key, raw_digest, raw_payload, schema_version)
					values (${ids.srcA}, ${ids.accB}, ${ids.orgA}, 'production', 'msg_x', ${hex64("x")}, ${new Uint8Array([1])}, 1)`,
			),
		).toBe(FK_VIOLATION)
	})

	test("an event cannot be granted to another tenant's app", async () => {
		expect(
			await attempt(
				() =>
					sql`insert into event_grants (event_id, app_id, org_id, environment) values (${ids.evtA}, ${ids.appB}, ${ids.orgA}, 'production')`,
			),
		).toBe(FK_VIOLATION)
		expect(
			await attempt(
				() =>
					sql`insert into event_grants (event_id, app_id, org_id, environment) values (${ids.evtA}, ${ids.appB}, ${ids.orgB}, 'production')`,
			),
		).toBe(FK_VIOLATION)
	})

	test("a subscription version cannot use another app's destination", async () => {
		expect(
			await attempt(
				() =>
					sql`insert into subscription_versions (subscription_id, app_id, revision, destination_id, url, secret_ref) values (${ids.subA}, ${ids.appA}, 2, ${ids.destA2}, 'https://hooks.qa.example/x', 's')`,
			),
		).toBe(FK_VIOLATION)
	})

	test("the active version must belong to the same subscription", async () => {
		expect(await attempt(() => sql`update subscriptions set active_version_id = ${ids.verA2} where id = ${ids.subA}`)).toBe(FK_VIOLATION)
	})
})

describe("authorization (DB-enforced)", () => {
	let ids: Record<string, string>
	beforeAll(async () => {
		ids = await seed()
	})

	test("no delivery for an app without a grant for the event", async () => {
		// appA2 subscribes to the same source but holds no grant for evtA.
		expect(
			await attempt(
				() =>
					sql`insert into deliveries (event_id, app_id, subscription_id, subscription_version_id, body) values (${ids.evtA}, ${ids.appA2}, ${ids.subA2}, ${ids.verA2}, '{}')`,
			),
		).toBe(FK_VIOLATION)
	})

	test("a granted app cannot use another app's subscription", async () => {
		expect(
			await attempt(
				() =>
					sql`insert into deliveries (event_id, app_id, subscription_id, subscription_version_id, body) values (${ids.evtA}, ${ids.appA}, ${ids.subA2}, ${ids.verA2}, '{}')`,
			),
		).toBe(FK_VIOLATION)
	})

	test("the delivery's version must belong to its subscription", async () => {
		expect(
			await attempt(
				() =>
					sql`insert into deliveries (event_id, app_id, subscription_id, subscription_version_id, body) values (${ids.evtA}, ${ids.appA}, ${ids.subA}, ${ids.verA2}, '{}')`,
			),
		).toBe(FK_VIOLATION)
		expect(
			await attempt(
				() =>
					sql`insert into deliveries (event_id, app_id, subscription_id, subscription_version_id, body) values (${ids.evtA}, ${ids.appA}, ${ids.subA}, ${ids.verA}, '{}')`,
			),
		).toBe("ok")
	})
})

describe("idempotency under concurrency", () => {
	let ids: Record<string, string>
	beforeAll(async () => {
		ids = await seed()
	})

	test("20 concurrent accepts of the same (source, external_key) produce one logical event", async () => {
		const results = await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				attempt(
					() => sql`insert into events (source_id, provider_account_id, org_id, environment, external_key, raw_digest, raw_payload, schema_version)
						values (${ids.srcA}, ${ids.accA}, ${ids.orgA}, 'production', 'msg_concurrent', ${hex64(`c${i}`)}, ${new Uint8Array([i])}, 1)`,
				),
			),
		)
		expect(results.filter((r) => r === "ok")).toHaveLength(1)
		expect(results.filter((r) => r === UNIQUE_VIOLATION)).toHaveLength(19)
		const [row] = await sql`select count(*)::int as n from events where source_id = ${ids.srcA} and external_key = 'msg_concurrent'`
		expect(row.n).toBe(1)
	})

	test("20 concurrent fan-outs to the same (event, subscription) produce one delivery", async () => {
		const results = await Promise.all(
			Array.from(
				{ length: 20 },
				() =>
					sql`insert into deliveries (event_id, app_id, subscription_id, subscription_version_id, body) values (${ids.evtA}, ${ids.appA}, ${ids.subA}, ${ids.verA}, '{}')
					on conflict (event_id, subscription_id) do nothing returning id`,
			),
		)
		expect(results.filter((rows) => rows.length === 1)).toHaveLength(1)
		const [row] = await sql`select count(*)::int as n from deliveries where event_id = ${ids.evtA} and subscription_id = ${ids.subA}`
		expect(row.n).toBe(1)
	})

	test("one outbox row per (kind, entity, generation)", async () => {
		const entity = crypto.randomUUID()
		await sql`insert into outbox (kind, entity_id) values ('route_event', ${entity})`
		expect(await attempt(() => sql`insert into outbox (kind, entity_id) values ('route_event', ${entity})`)).toBe(UNIQUE_VIOLATION)
		expect(await attempt(() => sql`insert into outbox (kind, entity_id, generation) values ('route_event', ${entity}, 2)`)).toBe("ok")
	})
})

describe("retention and state rules", () => {
	let ids: Record<string, string>
	beforeAll(async () => {
		ids = await seed()
		await sql`insert into deliveries (event_id, app_id, subscription_id, subscription_version_id, body) values (${ids.evtA}, ${ids.appA}, ${ids.subA}, ${ids.verA}, '{}')`
	})

	test("referenced rows cannot be destructively deleted", async () => {
		expect(await attempt(() => sql`delete from subscription_versions where id = ${ids.verA}`)).toBe(FK_VIOLATION)
		expect(await attempt(() => sql`delete from applications where id = ${ids.appA}`)).toBe(FK_VIOLATION)
		expect(await attempt(() => sql`delete from events where id = ${ids.evtA}`)).toBe(FK_VIOLATION)
	})

	test("state, environment and value checks", async () => {
		expect(await attempt(() => sql`update deliveries set state = 'teleported' where event_id = ${ids.evtA}`)).toBe(CHECK_VIOLATION)
		expect(await attempt(() => sql`update deliveries set state = 'leased' where event_id = ${ids.evtA}`)).toBe(CHECK_VIOLATION) // lease token required
		expect(await attempt(() => sql`update deliveries set state = 'delivered' where event_id = ${ids.evtA}`)).toBe(CHECK_VIOLATION) // delivered_at required
		expect(await attempt(() => sql`insert into applications (org_id, environment, slug) values (${ids.orgA}, 'prod', 'x-app')`)).toBe(
			CHECK_VIOLATION,
		)
		expect(await attempt(() => sql`update events set routing_state = 'quarantined' where id = ${ids.evtA}`)).toBe(CHECK_VIOLATION) // reason required
		expect(
			await attempt(
				() =>
					sql`insert into subscription_versions (subscription_id, app_id, revision, destination_id, url, secret_ref) values (${ids.subA}, ${ids.appA}, 3, ${ids.destA}, 'http://hooks.agt.example/x', 's')`,
			),
		).toBe(CHECK_VIOLATION)
		const [d] = await sql`select id from deliveries where event_id = ${ids.evtA}`
		expect(
			await attempt(
				() =>
					sql`insert into delivery_attempts (delivery_id, cycle, attempt_number, started_at, http_status) values (${d.id}, 1, 1, now(), 700)`,
			),
		).toBe(CHECK_VIOLATION)
	})
})
