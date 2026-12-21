/**
 * WG-023 (AIR-1853) acceptance:
 *  1. Flush ONLY the isolated test Redis DB (index 15) while events are pending: recovery recreates the work.
 *  2. Kill the relay or the worker at each transaction boundary: no accepted pending work is stranded.
 * A "kill" is simulated by running a step up to a boundary and abandoning it (no further code runs), then
 * starting a fresh worker. The consumer-crash-mid-handler boundary is covered by the queue contract suite
 * (SIGKILL test, packages/queue).
 */
import { RedisClient, SQL } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Fiber, Redacted } from "effect"
import { dispatchId, type ExternalKey, type SourceRecord } from "@webhook-gateway/contracts"
import { type DeliveryRequest, makeProviderRegistry, makeTokenIssuer, type TransportResult } from "@webhook-gateway/core"
import {
	acceptEvent,
	claimDelivery,
	claimOutboxForRelay,
	createDestination,
	setDestinationLimits,
	createSource,
	createSubscription,
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	grantResource,
	importPayloadKeys,
	makePayloadStore,
	runMigrations,
} from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { makeWorkQueue, queueLayer } from "@webhook-gateway/queue"
import { generateSigningSecret } from "@webhook-gateway/security"
import { createFreshDatabase, emailEvent } from "@webhook-gateway/testing"
import { routeOnce, runWorker, type WorkerDeps, type WorkerOptions } from "../../src/worker.ts"

const UNLIMITED = { maxConcurrency: 1_000, ratePerSecond: 100_000, failureThreshold: 1_000_000 }

const EMAIL_ID = "4ef9a417-02e9-4d39-ad75-9611e0fcc33c"
/** Isolated logical Redis database for these tests only. */
const REDIS_URL = `${(process.env.REDIS_URL ?? "redis://127.0.0.1:6379").replace(/\/\d+$/, "")}/15`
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
let source: SourceRecord
const redis = new RedisClient(REDIS_URL)

const requests: DeliveryRequest[] = []
const send = (request: DeliveryRequest) =>
	Effect.sync((): TransportResult => {
		requests.push(request)
		return { _tag: "Response", status: 204, retryAfter: undefined, bodyBytesRead: 0, durationMs: 1 }
	})
const deps: () => WorkerDeps = () => ({
	db,
	payloads,
	registry,
	issuer,
	signingSecrets: (ref) => Effect.succeed(secrets[ref] ? [Redacted.make(secrets[ref]!)] : []),
	send,
	log: () => {},
	random: () => 0.5,
})
/** Short leases and redispatch windows so recovery happens within the test. */
const fast: WorkerOptions = {
	relay: { pollMs: 50, batch: 100, leaseMs: 300, redispatchAfterMs: 300 },
	routing: { concurrency: 2 },
	delivery: { concurrency: 4, leaseMs: 500, maxAttempts: 6 },
	recovery: { intervalMs: 100, stalledAfterMs: 60_000 },
}
const prefix = `wg023:${crypto.randomUUID()}:`
const startWorker = (options: WorkerOptions = fast) =>
	Effect.runFork(
		runWorker(deps(), options).pipe(Effect.scoped, Effect.provide(queueLayer(REDIS_URL, { prefix, pollInterval: "15 seconds" }))),
	)

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await run(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 20 })
	db = drizzle({ client: sql })
	payloadDir = await mkdtemp(join(tmpdir(), "wg023-"))
	payloads = makePayloadStore({
		keys: await importPayloadKeys([`k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`]),
		directory: payloadDir,
		minFreeBytes: 0,
	})
	const orgId = await run(ensureOrganization(db, "Acme"))
	const appId = await run(ensureApplication(db, { orgId, environment: "production", slug: "agt-engine" }))
	const accountId = await run(
		ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: "team" }),
	)
	source = await run(createSource(db, { providerAccountId: accountId, secretRef: "resend/prod", actor: "t" }))
	await run(grantResource(db, { accountId, appId, resourceKind: "email", externalId: EMAIL_ID, actor: "t" }))
	for (const n of [1, 2]) {
		const host = `h${n}.agt.example`
		secrets[`sub/${n}`] = generateSigningSecret()
		const destination = await run(createDestination(db, { appId, approvedHost: host, actor: "t" }))
		// Not a WG-028 test: lift destination limits so bursts of test deliveries are never deferred.
		await run(setDestinationLimits(db, destination, UNLIMITED))
		await run(
			createSubscription(db, {
				appId,
				sourceId: source.id,
				destinationId: destination,
				url: `https://${host}/hook`,
				secretRef: `sub/${n}`,
				filter: { eventTypes: ["*"], where: [] },
				actor: "t",
			}),
		)
	}
	await redis.send("FLUSHDB", [])
})

afterAll(async () => {
	await redis.send("FLUSHDB", [])
	redis.close()
	await sql?.close()
	await fresh?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

const ingest = async (key: string) => {
	const body = new TextEncoder().encode(emailEvent("email.delivered"))
	const verified = { externalKey: key as ExternalKey, signedAt: new Date(), body }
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
	return { eventId: accepted.eventId, routeWorkId: work.id as string }
}
const settled = async (eventIds: ReadonlyArray<string>) => {
	const [row] = await sql`
		select
			(select count(*) from deliveries where event_id = any(${eventIds}) and state = 'delivered')::int as delivered,
			(select count(*) from deliveries where event_id = any(${eventIds}))::int as total,
			(select count(*) from events where id = any(${eventIds}) and routing_state = 'routed')::int as routed,
			(select count(*) from outbox o where o.completed_at is null and (o.entity_id = any(${eventIds}) or o.entity_id in (select id from deliveries where event_id = any(${eventIds}))))::int as open_work`
	return row as { delivered: number; total: number; routed: number; open_work: number }
}
const waitUntil = async (check: () => Promise<boolean>, timeoutMs = 15_000) => {
	const end = Date.now() + timeoutMs
	while (Date.now() < end) {
		if (await check()) return true
		await Bun.sleep(100)
	}
	return false
}

describe("WG-023 recovery", () => {
	test("flushing the isolated Redis DB while events are pending: the recovery path recreates the work", async () => {
		const events = [await ingest("msg_flush_1"), await ingest("msg_flush_2")]
		// Relay only (no consumers): the routing work is published to Redis and sits there.
		const relayOnly = startWorker({ ...fast, routing: { concurrency: 0 }, delivery: { ...fast.delivery, concurrency: 0 } })
		expect(
			await waitUntil(async () => {
				const rows =
					await sql`select count(*)::int as n from outbox where id = any(${events.map((e) => e.routeWorkId)}) and next_dispatch_at is not null`
				return rows[0].n === 2
			}),
		).toBe(true)
		await run(Fiber.interrupt(relayOnly))
		expect(Number(await redis.send("DBSIZE", []))).toBeGreaterThan(0)

		await redis.send("FLUSHDB", []) // only database 15
		expect(Number(await redis.send("DBSIZE", []))).toBe(0)

		const worker = startWorker()
		const ids = events.map((e) => e.eventId)
		expect(await waitUntil(async () => (await settled(ids)).delivered === 4)).toBe(true)
		expect(await settled(ids)).toEqual({ delivered: 4, total: 4, routed: 2, open_work: 0 })
		const versions = await sql`select dispatch_version from outbox where id = any(${events.map((e) => e.routeWorkId)})`
		expect(versions.every((v: { dispatch_version: number }) => v.dispatch_version >= 2)).toBe(true)
		await run(Fiber.interrupt(worker))
	})

	test("a crash at every transaction boundary leaves no accepted work stranded", async () => {
		// B1 · relay claimed (and committed) but crashed before offering to Redis.
		const b1 = await ingest("msg_b1")
		await run(claimOutboxForRelay(db, { now: new Date(), limit: 100, leaseMs: 300 }))

		// B2 · relay offered to Redis but crashed before marking the row published.
		const b2 = await ingest("msg_b2")
		const claimed = await run(claimOutboxForRelay(db, { now: new Date(), limit: 100, leaseMs: 300 }))
		await run(
			Effect.gen(function* () {
				const queue = yield* makeWorkQueue({ name: "route" })
				for (const item of claimed.items)
					yield* queue.offer({ workId: item.workId, dispatchVersion: item.dispatchVersion } as never, { id: dispatchId(item as never) })
			}).pipe(Effect.provide(queueLayer(REDIS_URL, { prefix }))),
		)

		// B3 · delivery claimed (committed) but the worker died before sending.
		// B4 · request sent and received, but the worker died before committing the outcome.
		const b34 = await ingest("msg_b34")
		await run(routeOnce(deps(), fast, b34.routeWorkId))
		const deliveryWork =
			await sql`select o.id from outbox o join deliveries d on d.id = o.entity_id where o.kind = 'deliver' and d.event_id = ${b34.eventId} and o.completed_at is null`
		const b3 = await run(claimDelivery(db, { workId: deliveryWork[0].id, now: new Date(), leaseMs: 300 }))
		const b4 = await run(claimDelivery(db, { workId: deliveryWork[1].id, now: new Date(), leaseMs: 300 }))
		if (b3._tag !== "Claimed" || b4._tag !== "Claimed" || b4.body === null) throw new Error("expected claims")
		await run(
			send({
				url: b4.url,
				body: b4.body,
				signedHeaders: { "webhook-id": b4.deliveryId, "webhook-timestamp": "0", "webhook-signature": "v1,x" },
			}),
		)

		// A fresh worker starts after the "crashes".
		const worker = startWorker()
		const ids = [b1.eventId, b2.eventId, b34.eventId]
		expect(await waitUntil(async () => (await settled(ids)).delivered === 6)).toBe(true)
		expect(await settled(ids)).toEqual({ delivered: 6, total: 6, routed: 3, open_work: 0 })
		const [stuck] = await sql`select count(*)::int as n from deliveries where state = 'processing'`
		expect(stuck.n).toBe(0)
		// Crashed claims are visible as uncertain attempts, followed by a successful one under the same message id.
		const attempts =
			await sql`select delivery_id, outcome from delivery_attempts where delivery_id = any(${[b3.deliveryId, b4.deliveryId]}) order by attempt_number`
		for (const id of [b3.deliveryId, b4.deliveryId]) {
			expect(attempts.filter((a: { delivery_id: string }) => a.delivery_id === id).map((a: { outcome: string }) => a.outcome)).toEqual([
				"uncertain",
				"delivered",
			])
		}
		// B4's consumer saw the same webhook-id twice (at-least-once): consumers dedupe on it.
		expect(requests.filter((r) => r.signedHeaders["webhook-id"] === b4.deliveryId)).toHaveLength(2)
		await run(Fiber.interrupt(worker))
	})
})
