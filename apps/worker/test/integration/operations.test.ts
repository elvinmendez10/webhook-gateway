/**
 * WG-029 (AIR-1866) acceptance: replay, cancellation, emergency revoke and routing reprocess.
 *  - replay twice with the same idempotency key produces one new cycle; a changed request conflicts;
 *  - unauthorized replay is denied (other app, other environment, other org);
 *  - revoked grants prevent replay and new attempts; already-started requests are reported, not recalled.
 */
import { SQL } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Redacted } from "effect"
import type { ExternalKey, SourceRecord } from "@webhook-gateway/contracts"
import { type DeliveryRequest, makeProviderRegistry, makeTokenIssuer, type TransportResult } from "@webhook-gateway/core"
import {
	acceptEvent,
	cancelDelivery,
	claimDelivery,
	createDestination,
	createSource,
	createSubscription,
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	grantResource,
	importPayloadKeys,
	makePayloadStore,
	type OperatorActor,
	replayDelivery,
	reprocessEvent,
	revokeAppGrants,
	runMigrations,
	setDestinationLimits,
} from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { generateSigningSecret } from "@webhook-gateway/security"
import { createFreshDatabase, emailEvent } from "@webhook-gateway/testing"
import { deliverOnce, routeOnce, type WorkerDeps, type WorkerOptions } from "../../src/worker.ts"

const adapter = makeResendAdapter()
const registry = makeProviderRegistry([adapter])
const issuer = await Effect.runPromise(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32))))
const secrets: Record<string, string> = {}
const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
let db: ReturnType<typeof drizzle>
let payloadDir: string
let payloads: ReturnType<typeof makePayloadStore>

let orgId: string
let appId: string
let otherAppId: string
let accountId: string
let source: SourceRecord
let admin: OperatorActor
let appActor: OperatorActor

const requests: DeliveryRequest[] = []
let respond: () => TransportResult = () => ok(204)
const ok = (status: number): TransportResult => ({ _tag: "Response", status, retryAfter: undefined, bodyBytesRead: 0, durationMs: 1 })
const deps: WorkerDeps = {
	get db() {
		return db
	},
	get payloads() {
		return payloads
	},
	registry,
	issuer,
	signingSecrets: (ref) => Effect.succeed(secrets[ref] ? [Redacted.make(secrets[ref]!)] : []),
	send: (request) =>
		Effect.sync(() => {
			requests.push(request)
			return respond()
		}),
	log: () => {},
	random: () => 0.5,
}
const options: WorkerOptions = {
	relay: { pollMs: 50, batch: 50, leaseMs: 2_000, redispatchAfterMs: 60_000 },
	routing: { concurrency: 1 },
	delivery: { concurrency: 1, leaseMs: 30_000, maxAttempts: 6 },
	recovery: { intervalMs: 1_000, stalledAfterMs: 60_000 },
}

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await run(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 10 })
	db = drizzle({ client: sql })
	payloadDir = await mkdtemp(join(tmpdir(), "wg029-"))
	payloads = makePayloadStore({
		keys: await importPayloadKeys([`k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`]),
		directory: payloadDir,
		minFreeBytes: 0,
	})
	orgId = await run(ensureOrganization(db, "Acme"))
	appId = await run(ensureApplication(db, { orgId, environment: "production", slug: "agt-engine" }))
	otherAppId = await run(ensureApplication(db, { orgId, environment: "production", slug: "billing" }))
	accountId = await run(ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: "team" }))
	source = await run(createSource(db, { providerAccountId: accountId, secretRef: "resend/prod", actor: "t" }))
	secrets["sub/agt"] = generateSigningSecret()
	const destination = await run(createDestination(db, { appId, approvedHost: "hooks.agt.example", actor: "t" }))
	await run(setDestinationLimits(db, destination, { maxConcurrency: 1_000, ratePerSecond: 100_000, failureThreshold: 1_000_000 }))
	await run(
		createSubscription(db, {
			appId,
			sourceId: source.id,
			destinationId: destination,
			url: "https://hooks.agt.example/hook",
			secretRef: "sub/agt",
			filter: { eventTypes: ["*"], where: [] },
			actor: "t",
		}),
	)
	admin = { kind: "admin", id: "ops@acme", orgId, environment: "production" }
	appActor = { kind: "app", id: "agt-engine-key", appId, orgId, environment: "production" }
})

afterAll(async () => {
	await sql?.close()
	await fresh?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

let counter = 0
/** Accepts an event for a fresh email id (granted to the app unless `owned` is false) and routes it. */
const ingest = async (opts: { owned?: boolean; route?: boolean } = {}) => {
	const emailId = crypto.randomUUID()
	if (opts.owned !== false) await run(grantResource(db, { accountId, appId, resourceKind: "email", externalId: emailId, actor: "t" }))
	const key = `msg_ops_${++counter}` as ExternalKey
	const body = new TextEncoder().encode(emailEvent("email.delivered", emailId))
	const verified = { externalKey: key, signedAt: new Date(), body }
	const outcome = await run(adapter.normalize(verified, source))
	const payload = await run(payloads.put(body, { scope: `${source.id}:${key}` }))
	const accepted = await run(
		acceptEvent(db, {
			source,
			verified,
			outcome,
			receivedAt: new Date(),
			rawDigest: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
			payload,
		}),
	)
	const [work] = await sql`select id from outbox where kind = 'route_event' and entity_id = ${accepted.eventId}`
	if (opts.route !== false)
		await run(routeOnce(deps, opts.owned === false ? { ...options, routing: { concurrency: 1, maxPendingMs: 0 } } : options, work.id))
	const [delivery] = await sql`select id from deliveries where event_id = ${accepted.eventId}`
	return { eventId: accepted.eventId, emailId, deliveryId: delivery?.id as string | undefined }
}
const openWork = async (deliveryId: string) => {
	const rows = await sql`select id from outbox where kind = 'deliver' and entity_id = ${deliveryId} and completed_at is null`
	return rows.map((r: { id: string }) => r.id)
}
const deliver = async (deliveryId: string) => {
	const [work] = await openWork(deliveryId)
	return run(deliverOnce(deps, options, work!))
}
const deliveryRow = async (id: string) => {
	const [row] = await sql`select state, cycle, generation, attempt_count, last_error_code from deliveries where id = ${id}`
	return row as { state: string; cycle: number; generation: number; attempt_count: number; last_error_code: string | null }
}
const auditCount = async (action: string, targetId: string) => {
	const [row] = await sql`select count(*)::int as n from audit_log where action = ${action} and target_id = ${targetId}`
	return row.n as number
}
const now = () => new Date()

describe("WG-029 replay", () => {
	test("replaying twice with the same idempotency key produces one new cycle; a changed request conflicts", async () => {
		const { deliveryId } = await ingest()
		respond = () => ok(204)
		expect(await deliver(deliveryId!)).toBe("Delivered")

		const request = {
			actor: admin,
			deliveryId: deliveryId!,
			reason: "consumer lost the event",
			idempotencyKey: "replay-key-0001",
			now: now(),
		}
		const first = await run(replayDelivery(db, request))
		expect(first).toMatchObject({ _tag: "Replayed", cycle: 2, repeated: false })
		const second = await run(replayDelivery(db, { ...request, now: now() }))
		expect(second).toEqual({ ...first, repeated: true } as never)
		expect(await run(replayDelivery(db, { ...request, reason: "a different reason" }))).toEqual({
			_tag: "Rejected",
			reason: "idempotency_conflict",
		})

		expect(await deliveryRow(deliveryId!)).toMatchObject({ state: "pending", cycle: 2, attempt_count: 0 })
		expect(await openWork(deliveryId!)).toHaveLength(1)
		const [replays] = await sql`select count(*)::int as n from replay_requests where delivery_id = ${deliveryId}`
		expect(replays.n).toBe(1)
		expect(await auditCount("delivery.replay", deliveryId!)).toBe(1)

		// The new cycle sends the same delivery identity (webhook-id) again, as attempt 1 of cycle 2.
		expect(await deliver(deliveryId!)).toBe("Delivered")
		const sends = requests.filter((r) => r.signedHeaders["webhook-id"] === deliveryId)
		expect(sends).toHaveLength(2)
		const attempts =
			await sql`select cycle, attempt_number, outcome from delivery_attempts where delivery_id = ${deliveryId} order by cycle`
		expect(attempts).toEqual([
			{ cycle: 1, attempt_number: 1, outcome: "delivered" },
			{ cycle: 2, attempt_number: 1, outcome: "delivered" },
		])
		// The key is now spent for this app: reusing it for another delivery conflicts.
		const other = await ingest()
		await deliver(other.deliveryId!)
		expect(await run(replayDelivery(db, { ...request, deliveryId: other.deliveryId!, now: now() }))).toEqual({
			_tag: "Rejected",
			reason: "idempotency_conflict",
		})
	})

	test("only terminal deliveries replay; in-flight ones are rejected", async () => {
		const { deliveryId } = await ingest()
		const base = { actor: admin, deliveryId: deliveryId!, reason: "operator replay", now: now() }
		expect(await run(replayDelivery(db, { ...base, idempotencyKey: "replay-pending-1" }))).toEqual({
			_tag: "Rejected",
			reason: "not_terminal",
		})
		const [work] = await openWork(deliveryId!)
		const claim = await run(claimDelivery(db, { workId: work!, now: now(), leaseMs: 30_000 }))
		expect(claim._tag).toBe("Claimed")
		expect(await run(replayDelivery(db, { ...base, idempotencyKey: "replay-processing-1" }))).toEqual({
			_tag: "Rejected",
			reason: "in_progress",
		})
	})

	test("unauthorized replay is denied without revealing the delivery", async () => {
		const { deliveryId } = await ingest()
		respond = () => ok(204)
		await deliver(deliveryId!)
		const base = { deliveryId: deliveryId!, reason: "try it", idempotencyKey: "replay-unauth-1", now: now() }
		const notFound = { _tag: "Rejected", reason: "not_found" } as const
		expect(await run(replayDelivery(db, { ...base, actor: { ...appActor, appId: otherAppId } as OperatorActor }))).toEqual(notFound)
		expect(await run(replayDelivery(db, { ...base, actor: { ...admin, environment: "staging" } as OperatorActor }))).toEqual(notFound)
		expect(await run(replayDelivery(db, { ...base, actor: { ...admin, orgId: crypto.randomUUID() } as OperatorActor }))).toEqual(notFound)
		expect(await run(replayDelivery(db, { ...base, actor: admin, idempotencyKey: "short" }))).toEqual({
			_tag: "Rejected",
			reason: "invalid_request",
		})
		// The owning application itself may replay its own delivery.
		expect(await run(replayDelivery(db, { ...base, actor: appActor }))).toMatchObject({ _tag: "Replayed", cycle: 2 })
		expect(await auditCount("delivery.replay", deliveryId!)).toBe(1)
	})

	test("a replayed cycle gets a fresh retry window (max age counts from the cycle start)", async () => {
		const { deliveryId } = await ingest()
		respond = () => ok(503)
		await deliver(deliveryId!)
		// Exhaust it as if it were two days old: the next failure dead-letters on max age.
		await sql`update deliveries set created_at = now() - interval '2 days', cycle_started_at = now() - interval '2 days', due_at = now() - interval '1 second' where id = ${deliveryId}`
		await sql`update outbox set available_at = now() - interval '1 second' where entity_id = ${deliveryId} and completed_at is null`
		expect(await deliver(deliveryId!)).toBe("DeadLetter")
		expect(await deliveryRow(deliveryId!)).toMatchObject({ state: "dead_letter", last_error_code: "max_age_exceeded" })

		await run(
			replayDelivery(db, {
				actor: admin,
				deliveryId: deliveryId!,
				reason: "endpoint fixed",
				idempotencyKey: "replay-old-0001",
				now: now(),
			}),
		)
		expect(await deliver(deliveryId!)).toBe("Retry")
		expect(await deliveryRow(deliveryId!)).toMatchObject({ state: "retrying", cycle: 2, attempt_count: 1 })
	})
})

describe("WG-029 cancel and emergency revoke", () => {
	test("cancel stops a retrying delivery, keeps its attempts and is idempotent", async () => {
		const { deliveryId } = await ingest()
		respond = () => ok(503)
		expect(await deliver(deliveryId!)).toBe("Retry")
		const input = { actor: appActor, deliveryId: deliveryId!, reason: "customer asked to stop", now: now() }
		expect(await run(cancelDelivery(db, input))).toEqual({ _tag: "Cancelled", deliveryId: deliveryId!, repeated: false })
		expect(await run(cancelDelivery(db, input))).toEqual({ _tag: "Cancelled", deliveryId: deliveryId!, repeated: true })
		expect(await deliveryRow(deliveryId!)).toMatchObject({ state: "cancelled", last_error_code: "cancelled_by_operator" })
		expect(await openWork(deliveryId!)).toHaveLength(0)
		const [attempts] = await sql`select count(*)::int as n from delivery_attempts where delivery_id = ${deliveryId}`
		expect(attempts.n).toBe(1)
		expect(await auditCount("delivery.cancel", deliveryId!)).toBe(1)

		const done = await ingest()
		respond = () => ok(204)
		await deliver(done.deliveryId!)
		expect(await run(cancelDelivery(db, { ...input, deliveryId: done.deliveryId! }))).toEqual({
			_tag: "Rejected",
			reason: "not_cancellable",
		})
	})

	test("revoked grants cancel pending work, block new attempts and replays, and report in-flight requests", async () => {
		respond = () => ok(204)
		const delivered = await ingest()
		await deliver(delivered.deliveryId!)
		respond = () => ok(503)
		const retrying = await ingest()
		await deliver(retrying.deliveryId!)
		const inFlight = await ingest()
		const [inFlightWork] = await openWork(inFlight.deliveryId!)
		const claim = await run(claimDelivery(db, { workId: inFlightWork!, now: now(), leaseMs: 30_000 }))
		expect(claim._tag).toBe("Claimed")

		const eventIds = [delivered.eventId, retrying.eventId, inFlight.eventId]
		expect(await run(revokeAppGrants(db, { actor: appActor, appId, eventIds, reason: "leak", now: now() }))).toEqual({
			_tag: "Rejected",
			reason: "forbidden",
		})
		const result = await run(revokeAppGrants(db, { actor: admin, appId, eventIds, reason: "suspected credential leak", now: now() }))
		expect(result).toEqual({ _tag: "Revoked", grantsRevoked: 3, deliveriesCancelled: 1, inFlight: 1 })
		expect(await deliveryRow(retrying.deliveryId!)).toMatchObject({ state: "cancelled", last_error_code: "grant_revoked" })
		expect(await openWork(retrying.deliveryId!)).toHaveLength(0)
		expect(await auditCount("grants.revoke", appId)).toBe(1)

		// No replay of a delivery whose grant is revoked.
		expect(
			await run(
				replayDelivery(db, {
					actor: admin,
					deliveryId: delivered.deliveryId!,
					reason: "replay after revoke",
					idempotencyKey: "replay-revoked-1",
					now: now(),
				}),
			),
		).toEqual({ _tag: "Rejected", reason: "grant_revoked" })

		// The in-flight request could not be recalled; its retry is cancelled at the next claim instead of sent.
		if (claim._tag !== "Claimed") throw new Error("expected claim")
		await sql`update deliveries set state = 'retrying', lease_token = null, lease_until = null where id = ${inFlight.deliveryId}`
		const sentBefore = requests.length
		expect(await run(claimDelivery(db, { workId: inFlightWork!, now: now(), leaseMs: 30_000 }))).toEqual({ _tag: "Cancelled" })
		expect(requests.length).toBe(sentBefore)
		expect(await deliveryRow(inFlight.deliveryId!)).toMatchObject({ state: "cancelled", last_error_code: "grant_revoked" })
	})
})

describe("WG-029 routing reprocess", () => {
	test("an unresolved event is re-routed after the owner is bound; administrator-only and idempotent", async () => {
		const unresolved = await ingest({ owned: false })
		const [event] = await sql`select routing_state from events where id = ${unresolved.eventId}`
		expect(event.routing_state).toBe("unresolved")
		expect(unresolved.deliveryId).toBeUndefined()

		const request = {
			actor: admin,
			eventId: unresolved.eventId,
			reason: "owner bound by operator",
			idempotencyKey: "reprocess-0001",
			now: now(),
		}
		expect(await run(reprocessEvent(db, { ...request, actor: appActor }))).toEqual({ _tag: "Rejected", reason: "forbidden" })
		expect(await run(reprocessEvent(db, { ...request, actor: { ...admin, environment: "staging" } as OperatorActor }))).toEqual({
			_tag: "Rejected",
			reason: "not_found",
		})

		// Correction: bind the email to the app, then reprocess.
		await run(grantResource(db, { accountId, appId, resourceKind: "email", externalId: unresolved.emailId, actor: "ops" }))
		const first = await run(reprocessEvent(db, request))
		expect(first).toMatchObject({ _tag: "Reprocessing", repeated: false })
		expect(await run(reprocessEvent(db, request))).toEqual({ ...first, repeated: true } as never)
		expect(await run(reprocessEvent(db, { ...request, reason: "something else" }))).toEqual({
			_tag: "Rejected",
			reason: "idempotency_conflict",
		})
		expect(await auditCount("event.reprocess", unresolved.eventId)).toBe(1)

		if (first._tag !== "Reprocessing") throw new Error("expected reprocessing")
		const routed = await run(routeOnce(deps, options, first.routingWorkId))
		expect(routed._tag).toBe("Routed")
		const [after] = await sql`select routing_state from events where id = ${unresolved.eventId}`
		expect(after.routing_state).toBe("routed")
		const [delivery] = await sql`select id from deliveries where event_id = ${unresolved.eventId}`
		respond = () => ok(204)
		expect(await deliver(delivery.id)).toBe("Delivered")

		// A routed event is not eligible: delivery replay is the tool for that.
		expect(await run(reprocessEvent(db, { ...request, idempotencyKey: "reprocess-0002" }))).toEqual({
			_tag: "Rejected",
			reason: "not_eligible",
		})
	})
})
