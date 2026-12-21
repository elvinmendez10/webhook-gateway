/**
 * Repository acceptance against a fresh PostgreSQL database:
 * WG-008 sources · WG-009 acceptance/dedup · WG-011 ownership · WG-012 subscriptions.
 */
import { SQL } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Exit, Option } from "effect"
import type { ExternalKey, NormalizeOutcome, NormalizedEvent, SourceRecord, UtcTimestamp } from "@webhook-gateway/contracts"
import { createSendIntent, makeTokenIssuer, resolveOwnership, type AcceptOutcome, type StoredPayload } from "@webhook-gateway/core"
import { acceptEvent } from "../../src/events.ts"
import { runMigrations } from "../../src/migrations.ts"
import { addInboundAlias, grantResource, makeOwnershipStore } from "../../src/ownership.ts"
import {
	changeSourceSecretRef,
	createSource,
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	findSourceByPublicId,
	setSourceStatus,
} from "../../src/sources.ts"
import {
	createDestination,
	createSubscription,
	listActiveSubscriptions,
	reviseSubscription,
	setSubscriptionEnabled,
} from "../../src/subscriptions.ts"
import { createFreshDatabase } from "@webhook-gateway/testing"

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
let db: ReturnType<typeof drizzle>
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const issuer = await Effect.runPromise(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32))))

interface Tenant {
	orgId: string
	appId: string
	accountId: string
	source: SourceRecord
}
let a: Tenant
let b: Tenant

const tenant = async (name: string): Promise<Tenant> => {
	const orgId = await run(ensureOrganization(db, name))
	const appId = await run(ensureApplication(db, { orgId, environment: "production", slug: `${name.toLowerCase()}-app` }))
	const accountId = await run(
		ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: `team-${name}` }),
	)
	const source = await run(createSource(db, { providerAccountId: accountId, secretRef: `resend/prod/${name}`, actor: "test" }))
	return { orgId, appId, accountId, source }
}

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await Effect.runPromise(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 20 })
	db = drizzle({ client: sql })
	a = await tenant("Alpha")
	b = await tenant("Beta")
})

afterAll(async () => {
	await sql?.close()
	await fresh?.drop()
})

const newId = () => crypto.randomUUID()
const hex = (seed: string) => new Bun.CryptoHasher("sha256").update(seed).digest("hex")
const normalized = (source: SourceRecord, key: string, type = "email.delivered"): NormalizeOutcome => ({
	_tag: "Normalized",
	event: {
		schemaVersion: 1,
		externalKey: key as ExternalKey,
		provider: source.provider,
		sourceId: source.id,
		providerEventType: type,
		eventType: `com.resend.${type}`,
		family: "outbound_email",
		occurredAt: "2026-12-21T12:59:58.000Z" as UtcTimestamp,
		data: { email_id: "em_1" },
		hints: [],
	} as NormalizedEvent,
})
const inline: StoredPayload = { _tag: "Inline", ciphertext: new Uint8Array([1, 2, 3]) }
const accept = (
	source: SourceRecord,
	key: string,
	digestSeed: string,
	outcome: NormalizeOutcome = normalized(source, key),
	payload: StoredPayload = inline,
) =>
	Effect.runPromise(
		Effect.exit(
			acceptEvent(db, {
				source,
				verified: { externalKey: key as ExternalKey, signedAt: new Date(), body: new Uint8Array() },
				outcome,
				receivedAt: new Date(),
				rawDigest: hex(digestSeed),
				payload,
			}),
		),
	)
const count = async (table: string, where: string, param: string) =>
	(await sql.unsafe(`select count(*)::int as n from ${table} where ${where}`, [param]))[0].n as number

describe("WG-008 sources", () => {
	test("sources get random public ids and resolve with provider, account, org and environment from configuration", async () => {
		expect(a.source.publicId).toMatch(/^src_[A-Za-z0-9]{24}$/)
		expect(a.source.publicId).not.toBe(b.source.publicId)
		const found = await run(findSourceByPublicId(db, a.source.publicId))
		expect(Option.getOrThrow(found)).toEqual(a.source)
		expect(Option.isNone(await run(findSourceByPublicId(db, "src_DoesNotExist00000000")))).toBe(true)
	})

	test("status changes and secret-ref rotation/revocation are audited", async () => {
		const extra = await run(createSource(db, { providerAccountId: a.accountId, secretRef: "resend/prod/extra", actor: "ops@test" }))
		expect(await run(setSourceStatus(db, { sourceId: extra.id, status: "deprecated", actor: "ops@test", reason: "migration" }))).toBe(true)
		expect(await run(changeSourceSecretRef(db, { sourceId: extra.id, secretRef: "resend/prod/extra-v2", actor: "ops@test" }))).toBe(true)
		expect(
			await run(changeSourceSecretRef(db, { sourceId: extra.id, secretRef: "resend/prod/extra-v3", actor: "ops@test", emergency: true })),
		).toBe(true)
		const actions = (await sql`select action from audit_log where target_id = ${extra.id} order by id`).map(
			(r: { action: string }) => r.action,
		)
		expect(actions).toEqual(["source.create", "source.status.deprecated", "source.secret.rotate", "source.secret.revoke"])
		expect(Option.getOrThrow(await run(findSourceByPublicId(db, extra.publicId)))).toMatchObject({
			status: "deprecated",
			secretRef: "resend/prod/extra-v3",
		})
	})
})

describe("WG-009 durable acceptance", () => {
	test("ten simultaneous identical events create one logical event and one initial work row", async () => {
		const results = await Promise.all(Array.from({ length: 10 }, () => accept(a.source, "msg_burst", "same-body")))
		const outcomes = results.map((exit) => (Exit.isSuccess(exit) ? exit.value._tag : "failed"))
		expect(outcomes.filter((o) => o === "Accepted")).toHaveLength(1)
		expect(outcomes.filter((o) => o === "Duplicate")).toHaveLength(9)
		const eventId = (results.find((r) => Exit.isSuccess(r) && r.value._tag === "Accepted") as Exit.Success<AcceptOutcome, never>).value
			.eventId
		expect(await count("events", "external_key = $1", "msg_burst")).toBe(1)
		expect(await count("outbox", "entity_id = $1::uuid", eventId)).toBe(1)
	})

	test("a forced rollback leaves neither the event nor its work row visible", async () => {
		await sql.unsafe(`create function wg_fail() returns trigger language plpgsql as $$ begin raise exception 'forced'; end $$;
			create trigger wg_fail_outbox before insert on outbox for each row execute function wg_fail();`)
		try {
			const exit = await accept(a.source, "msg_rollback", "rb")
			expect(Exit.isFailure(exit)).toBe(true)
			expect(JSON.stringify(exit)).toContain("DatabaseUnavailable")
		} finally {
			await sql.unsafe("drop trigger wg_fail_outbox on outbox; drop function wg_fail();")
		}
		expect(await count("events", "external_key = $1", "msg_rollback")).toBe(0)
	})

	test("same key with different content: restricted conflict record, original untouched, no new work", async () => {
		const first = await accept(a.source, "msg_conflict", "original")
		const eventId = Exit.isSuccess(first) ? first.value.eventId : ""
		for (let i = 0; i < 2; i++) {
			const again = await accept(a.source, "msg_conflict", "changed", undefined, { _tag: "File", ref: "f".repeat(40) })
			expect(Exit.isSuccess(again) && again.value).toEqual({ _tag: "Conflict", eventId })
		}
		expect(await count("event_conflicts", "event_id = $1::uuid", eventId)).toBe(1)
		expect(await count("outbox", "entity_id = $1::uuid", eventId)).toBe(1)
		const [row] = await sql`select raw_digest from events where id = ${eventId}`
		expect(row.raw_digest).toBe(hex("original"))
	})

	test("verified unknown payloads are stored quarantined, without any work row", async () => {
		const quarantined: NormalizeOutcome = {
			_tag: "Quarantined",
			record: {
				schemaVersion: 1,
				externalKey: "msg_q" as ExternalKey,
				provider: a.source.provider,
				sourceId: a.source.id,
				reason: "unknown_type",
				paths: [],
				providerEventType: "email.teleported",
			},
		}
		const exit = await accept(a.source, "msg_q", "q", quarantined)
		expect(Exit.isSuccess(exit) && exit.value._tag).toBe("Quarantined")
		const eventId = Exit.isSuccess(exit) ? exit.value.eventId : ""
		const [row] = await sql`select routing_state, quarantine_reason, native_type from events where id = ${eventId}`
		expect(row).toEqual({ routing_state: "quarantined", quarantine_reason: "unknown_type", native_type: "email.teleported" })
		expect(await count("outbox", "entity_id = $1::uuid", eventId)).toBe(0)
	})

	test("the same external key under two different sources is two events", async () => {
		const [x, y] = await Promise.all([accept(a.source, "msg_shared_key", "s1"), accept(b.source, "msg_shared_key", "s1")])
		expect(Exit.isSuccess(x) && x.value._tag).toBe("Accepted")
		expect(Exit.isSuccess(y) && y.value._tag).toBe("Accepted")
	})
})

describe("WG-011 trusted ownership", () => {
	test("the same resource id in separate accounts never cross-routes", async () => {
		await run(
			grantResource(db, { accountId: a.accountId, appId: a.appId, resourceKind: "agent", externalId: "agent_1", actor: "ops@test" }),
		)
		await run(
			grantResource(db, { accountId: b.accountId, appId: b.appId, resourceKind: "agent", externalId: "agent_1", actor: "ops@test" }),
		)
		const store = makeOwnershipStore(db)
		const hint = [{ kind: "provider_resource" as const, resourceKind: "agent", externalId: "agent_1" }]
		const opts = { deferredResourceKinds: ["email"] }
		expect(await run(resolveOwnership(store, issuer, { accountId: a.accountId, hints: hint, now: new Date() }, opts))).toEqual({
			_tag: "Owned",
			owners: [{ appId: a.appId, environment: "production" }],
			via: "resource_binding",
		})
		expect(await run(resolveOwnership(store, issuer, { accountId: b.accountId, hints: hint, now: new Date() }, opts))).toMatchObject({
			owners: [{ appId: b.appId }],
		})
	})

	test("tampered app hints and forged tokens resolve to nobody; conflicting mappings quarantine", async () => {
		const store = makeOwnershipStore(db)
		const now = new Date()
		expect(
			await run(
				resolveOwnership(store, issuer, {
					accountId: a.accountId,
					hints: [{ kind: "provider_resource", resourceKind: "email", externalId: "em_unbound" }],
					now,
				}),
			),
		).toEqual({
			_tag: "Pending",
			reason: "awaiting_binding",
		})
		expect(
			await run(
				resolveOwnership(store, issuer, { accountId: a.accountId, hints: [{ kind: "correlation_token", token: "gwt_forged" }], now }),
			),
		).toEqual({
			_tag: "Quarantine",
			reason: "unknown_correlation_token",
		})
		const app2 = await run(ensureApplication(db, { orgId: a.orgId, environment: "production", slug: "alpha-second" }))
		const first = await run(
			createSendIntent(store, issuer, {
				appId: a.appId,
				environment: "production",
				accountId: a.accountId,
				idempotencyKey: "k1",
				now,
				newIntentId: newId,
			}),
		)
		const again = await run(
			createSendIntent(store, issuer, {
				appId: a.appId,
				environment: "production",
				accountId: a.accountId,
				idempotencyKey: "k1",
				now,
				newIntentId: newId,
			}),
		)
		expect(again).toEqual({ ...first, created: false })
		const second = await run(
			createSendIntent(store, issuer, {
				appId: app2,
				environment: "production",
				accountId: a.accountId,
				idempotencyKey: "k1",
				now,
				newIntentId: newId,
			}),
		)
		const email = { kind: "provider_resource" as const, resourceKind: "email", externalId: "em_contested" }
		expect(
			await run(
				resolveOwnership(store, issuer, { accountId: a.accountId, hints: [{ kind: "correlation_token", token: first.token }, email], now }),
			),
		).toMatchObject({ _tag: "Owned" })
		expect(
			await run(
				resolveOwnership(store, issuer, {
					accountId: a.accountId,
					hints: [{ kind: "correlation_token", token: second.token }, email],
					now,
				}),
			),
		).toEqual({
			_tag: "Quarantine",
			reason: "binding_conflict",
		})
	})

	test("the database rejects bindings and aliases that cross tenants", async () => {
		const crossBinding = await Effect.runPromise(
			Effect.exit(
				grantResource(db, { accountId: a.accountId, appId: b.appId, resourceKind: "domain", externalId: "d1", actor: "ops@test" }),
			),
		)
		expect(Exit.isFailure(crossBinding)).toBe(true)
		const crossAlias = await Effect.runPromise(
			Effect.exit(addInboundAlias(db, { accountId: a.accountId, appId: b.appId, address: "x@inbound.example", actor: "ops@test" })),
		)
		expect(Exit.isFailure(crossAlias)).toBe(true)
		await run(addInboundAlias(db, { accountId: a.accountId, appId: a.appId, address: "Support@Inbound.Example", actor: "ops@test" }))
		const aliases = await run(makeOwnershipStore(db).findAliases(a.accountId, ["support@inbound.example"]))
		expect(aliases).toEqual([{ address: "support@inbound.example", accountId: a.accountId, appId: a.appId, environment: "production" }])
	})
})

describe("WG-012 subscriptions", () => {
	const allEvents = { eventTypes: ["*"], where: [] }

	test("only HTTPS URLs on an approved host with a valid filter are accepted", async () => {
		const destination = await run(createDestination(db, { appId: a.appId, approvedHost: "hooks.alpha.example", actor: "ops@test" }))
		const attempt = (url: string, filter: unknown = allEvents) =>
			Effect.runPromise(
				Effect.exit(
					createSubscription(db, {
						appId: a.appId,
						sourceId: a.source.id,
						destinationId: destination,
						url,
						secretRef: "sub/a",
						filter: filter as never,
						actor: "ops@test",
					}),
				),
			)
		expect(JSON.stringify(await attempt("http://hooks.alpha.example/x"))).toContain("invalid_url")
		expect(JSON.stringify(await attempt("https://evil.example/x"))).toContain("host_not_approved")
		expect(JSON.stringify(await attempt("https://user:pw@hooks.alpha.example/x"))).toContain("invalid_url")
		expect(
			JSON.stringify(await attempt("https://hooks.alpha.example/x", { eventTypes: ["*"], where: [{ field: "eval", op: "eq", value: 1 }] })),
		).toContain("invalid_filter")
		expect(Exit.isSuccess(await attempt("https://hooks.alpha.example/resend"))).toBe(true)
	})

	test("only enabled subscriptions of authorized owners are listed; filters cannot widen access", async () => {
		const destA = await run(createDestination(db, { appId: a.appId, approvedHost: "listing.alpha.example", actor: "ops@test" }))
		const app2 = await run(ensureApplication(db, { orgId: a.orgId, environment: "production", slug: "alpha-listing-2" }))
		const destA2 = await run(createDestination(db, { appId: app2, approvedHost: "listing2.alpha.example", actor: "ops@test" }))
		const mine = await run(
			createSubscription(db, {
				appId: a.appId,
				sourceId: a.source.id,
				destinationId: destA,
				url: "https://listing.alpha.example/h",
				secretRef: "s",
				filter: allEvents,
				actor: "t",
			}),
		)
		const other = await run(
			createSubscription(db, {
				appId: app2,
				sourceId: a.source.id,
				destinationId: destA2,
				url: "https://listing2.alpha.example/h",
				secretRef: "s",
				filter: allEvents,
				actor: "t",
			}),
		)
		const listed = await run(listActiveSubscriptions(db, a.source.id, [{ appId: a.appId, environment: "production" }]))
		expect(listed.map((s) => s.subscriptionId)).toContain(mine.subscriptionId)
		expect(listed.map((s) => s.subscriptionId)).not.toContain(other.subscriptionId)
		expect(listed.every((s) => s.owner.appId === a.appId)).toBe(true)
		expect(await run(listActiveSubscriptions(db, a.source.id, []))).toEqual([])
		await run(setSubscriptionEnabled(db, { subscriptionId: mine.subscriptionId, enabled: false, actor: "t" }))
		const afterPause = await run(listActiveSubscriptions(db, a.source.id, [{ appId: a.appId, environment: "production" }]))
		expect(afterPause.map((s) => s.subscriptionId)).not.toContain(mine.subscriptionId)
	})

	test("revisions are immutable: queued deliveries keep their original endpoint", async () => {
		const dest = await run(createDestination(db, { appId: a.appId, approvedHost: "rev.alpha.example", actor: "ops@test" }))
		const sub = await run(
			createSubscription(db, {
				appId: a.appId,
				sourceId: a.source.id,
				destinationId: dest,
				url: "https://rev.alpha.example/v1",
				secretRef: "s1",
				filter: allEvents,
				actor: "t",
			}),
		)
		const evt = await accept(a.source, "msg_pinned", "pinned")
		const eventId = Exit.isSuccess(evt) ? evt.value.eventId : ""
		await sql`insert into event_grants (event_id, app_id, org_id, environment) values (${eventId}, ${a.appId}, ${a.orgId}, 'production')`
		await sql`insert into deliveries (event_id, app_id, subscription_id, subscription_version_id, body) values (${eventId}, ${a.appId}, ${sub.subscriptionId}, ${sub.versionId}, '{}')`
		const revised = await run(
			reviseSubscription(db, {
				subscriptionId: sub.subscriptionId,
				destinationId: dest,
				url: "https://rev.alpha.example/v2",
				secretRef: "s2",
				filter: allEvents,
				actor: "t",
			}),
		)
		expect(revised.revision).toBe(2)
		const [delivery] =
			await sql`select v.url, v.revision from deliveries d join subscription_versions v on v.id = d.subscription_version_id where d.subscription_id = ${sub.subscriptionId}`
		expect(delivery).toEqual({ url: "https://rev.alpha.example/v1", revision: 1 })
		const [active] = await run(listActiveSubscriptions(db, a.source.id, [{ appId: a.appId, environment: "production" }])).then((rows) =>
			rows.filter((r) => r.subscriptionId === sub.subscriptionId),
		)
		expect(active).toMatchObject({ url: "https://rev.alpha.example/v2", revision: 2, secretRef: "s2" })
	})
})
