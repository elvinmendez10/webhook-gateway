/**
 * PR 4 acceptance against a fresh PostgreSQL database (+ local Redis for the queue loop):
 * WG-022 routing fan-out/authorization · WG-025 claims/outcomes/stale leases · WG-021/023 relay + recovery
 * after lost Redis entries · WG-024 shutdown with an in-flight request.
 */
import { RedisClient, SQL } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Exit, Fiber, Redacted } from "effect"
import { Webhook } from "standardwebhooks"
import type { ExternalKey, SourceRecord } from "@webhook-gateway/contracts"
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
	markPublished,
	recordDeliveryOutcome,
	recoverExpiredLeases,
	runMigrations,
	scheduleWork,
	setSubscriptionEnabled,
} from "@webhook-gateway/db"
import { createHmac } from "node:crypto"
import { memorySecretStoreLayer } from "@webhook-gateway/core/testing"
import { makeElevenLabsAdapter } from "@webhook-gateway/provider-elevenlabs"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { queueLayer } from "@webhook-gateway/queue"
import { generateSigningSecret } from "@webhook-gateway/security"
import { createFreshDatabase, emailEvent } from "@webhook-gateway/testing"
import { deliverOnce, routeOnce, runWorker, type WorkerDeps, type WorkerOptions } from "../../src/worker.ts"

const UNLIMITED = { maxConcurrency: 1_000, ratePerSecond: 100_000, failureThreshold: 1_000_000 }

const EMAIL_ID = "4ef9a417-02e9-4d39-ad75-9611e0fcc33c"
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379"
const adapter = makeResendAdapter()
const registry = makeProviderRegistry([adapter])
const issuer = await Effect.runPromise(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32))))
const subscriptionSecrets: Record<string, string> = {}

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
let db: ReturnType<typeof drizzle>
let payloadDir: string
let payloads: ReturnType<typeof makePayloadStore>
let source: SourceRecord
let appA: string
let appB: string
const subsA: Array<{ subscriptionId: string; versionId: string }> = []
let subB: { subscriptionId: string; versionId: string }
const logs: string[] = []

const options: WorkerOptions = {
	relay: { pollMs: 50, batch: 50, leaseMs: 2_000, redispatchAfterMs: 60_000 },
	routing: { concurrency: 2, maxPendingMs: 15 * 60_000, retryDelayMs: 60_000 },
	delivery: { concurrency: 4, leaseMs: 30_000, maxAttempts: 6 },
	recovery: { intervalMs: 200, stalledAfterMs: 10 * 60_000 },
}

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)
/**
 * Rows get available_at from the database clock, which may run a few ms ahead of this process (e.g. a
 * Postgres VM): one-shot relay claims in tests use a margin so they never miss a just-written row.
 */
const soon = () => new Date(Date.now() + 1_000)

const scripted = (respond: (request: DeliveryRequest) => TransportResult | Promise<TransportResult>) => {
	const requests: DeliveryRequest[] = []
	const send = (request: DeliveryRequest) =>
		Effect.promise(async () => {
			requests.push(request)
			return respond(request)
		})
	return { requests, send }
}
const ok = (status: number): TransportResult => ({ _tag: "Response", status, retryAfter: undefined, bodyBytesRead: 0, durationMs: 3 })

const depsWith = (send: WorkerDeps["send"]): WorkerDeps => ({
	db,
	payloads,
	registry,
	issuer,
	signingSecrets: (ref) => Effect.succeed(subscriptionSecrets[ref] ? [Redacted.make(subscriptionSecrets[ref]!)] : []),
	send,
	log: (line) => logs.push(line),
	random: () => 0.5,
})

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await Effect.runPromise(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 20 })
	db = drizzle({ client: sql })
	payloadDir = await mkdtemp(join(tmpdir(), "wg-worker-"))
	payloads = makePayloadStore({
		keys: await importPayloadKeys([`k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`]),
		directory: payloadDir,
		minFreeBytes: 0,
	})
	const orgId = await run(ensureOrganization(db, "Acme"))
	appA = await run(ensureApplication(db, { orgId, environment: "production", slug: "agt-engine" }))
	appB = await run(ensureApplication(db, { orgId, environment: "production", slug: "qalitycs" }))
	const accountId = await run(
		ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: "team" }),
	)
	source = await run(createSource(db, { providerAccountId: accountId, secretRef: "resend/prod", actor: "t" }))
	await run(grantResource(db, { accountId, appId: appA, resourceKind: "email", externalId: EMAIL_ID, actor: "t" }))
	const all = { eventTypes: ["*"], where: [] }
	for (const n of [1, 2, 3]) {
		const host = `h${n}.agt.example`
		const destination = await run(createDestination(db, { appId: appA, approvedHost: host, actor: "t" }))
		// Not a WG-028 test: lift destination limits so bursts of test deliveries are never deferred.
		await run(setDestinationLimits(db, destination, UNLIMITED))
		subscriptionSecrets[`sub/a${n}`] = generateSigningSecret()
		subsA.push(
			await run(
				createSubscription(db, {
					appId: appA,
					sourceId: source.id,
					destinationId: destination,
					url: `https://${host}/hook`,
					secretRef: `sub/a${n}`,
					filter: all,
					actor: "t",
				}),
			),
		)
	}
	const destB = await run(createDestination(db, { appId: appB, approvedHost: "hooks.qa.example", actor: "t" }))
	// Not a WG-028 test: lift destination limits so bursts of test deliveries are never deferred.
	await run(setDestinationLimits(db, destB, UNLIMITED))
	subscriptionSecrets["sub/b"] = generateSigningSecret()
	subB = await run(
		createSubscription(db, {
			appId: appB,
			sourceId: source.id,
			destinationId: destB,
			url: "https://hooks.qa.example/hook",
			secretRef: "sub/b",
			filter: all,
			actor: "t",
		}),
	)
})

afterAll(async () => {
	await sql?.close()
	await fresh?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

/** Accepts a signed-equivalent Resend event and returns its id and routing work row id. */
const ingest = async (key: string, emailId = EMAIL_ID, type = "email.delivered") => {
	const body = new TextEncoder().encode(emailEvent(type, emailId))
	const verified = { externalKey: key as ExternalKey, signedAt: new Date(), body }
	const outcome = await Effect.runPromise(adapter.normalize(verified, source))
	const payload = await Effect.runPromise(payloads.put(body, { scope: `${source.id}:${key}` }))
	const accepted = await Effect.runPromise(
		acceptEvent(db, {
			source,
			verified,
			outcome,
			receivedAt: new Date(),
			rawDigest: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
			payload,
		}),
	)
	const [work] = await sql`select id from outbox where kind = 'route_event' and entity_id = ${accepted.eventId} and completed_at is null`
	return { eventId: accepted.eventId, routeWorkId: work?.id as string }
}
const deliveryWork = async (eventId: string) =>
	(await sql`select o.id as work_id, d.id as delivery_id, d.app_id, d.subscription_id from deliveries d join outbox o on o.entity_id = d.id and o.kind = 'deliver' and o.completed_at is null where d.event_id = ${eventId}`) as Array<{
		work_id: string
		delivery_id: string
		app_id: string
		subscription_id: string
	}>
const deliveredCount = async (eventId: string) =>
	(await sql`select count(*)::int as n from deliveries where event_id = ${eventId} and state = 'delivered'`)[0].n as number
const waitFor = async (check: () => Promise<boolean>, timeoutMs = 10_000) => {
	const end = Date.now() + timeoutMs
	while (Date.now() < end) {
		if (await check()) return true
		await Bun.sleep(100)
	}
	return false
}

describe("WG-022 authorized routing", () => {
	test("three authorized matching subscriptions → three deliveries and work rows; the unauthorized app gets none; rerouting adds nothing", async () => {
		const { eventId, routeWorkId } = await ingest("msg_fanout")
		const result = await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, routeWorkId))
		expect(result).toEqual({ _tag: "Routed", deliveries: 3, state: "routed" })
		const work = await deliveryWork(eventId)
		expect(work).toHaveLength(3)
		expect(new Set(work.map((w) => w.app_id))).toEqual(new Set([appA]))
		expect(work.map((w) => w.subscription_id)).not.toContain(subB.subscriptionId)
		const [grants] = await sql`select count(*)::int as n from event_grants where event_id = ${eventId}`
		expect(grants.n).toBe(1)

		// Reroute: event back to pending + a new routing generation → no duplicate deliveries.
		await sql`update events set routing_state = 'pending' where id = ${eventId}`
		await scheduleWork(db, { kind: "route_event", entityId: eventId, generation: 2, availableAt: new Date() })
		const [again] = await sql`select id from outbox where kind = 'route_event' and entity_id = ${eventId} and generation = 2`
		expect(await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, again.id))).toEqual({
			_tag: "Routed",
			deliveries: 0,
			state: "routed",
		})
		const [count] = await sql`select count(*)::int as n from deliveries where event_id = ${eventId}`
		expect(count.n).toBe(3)
	})

	test("unknown owner: routing is retried in a new generation, then the event becomes unresolved (zero deliveries)", async () => {
		const { eventId, routeWorkId } = await ingest("msg_unowned", "em_not_bound")
		const first = await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, routeWorkId))
		expect(first._tag).toBe("Rescheduled")
		const [next] =
			await sql`select id, generation from outbox where kind = 'route_event' and entity_id = ${eventId} and completed_at is null`
		expect(next.generation).toBe(2)
		await sql`update events set received_at = now() - interval '20 minutes' where id = ${eventId}`
		expect(await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, next.id))).toEqual({
			_tag: "Terminal",
			state: "unresolved",
			reason: "owner_not_resolved_in_time",
		})
		const [count] = await sql`select count(*)::int as n from deliveries where event_id = ${eventId}`
		expect(count.n).toBe(0)
	})
})

describe("WG-025 delivery claims and outcomes", () => {
	test("2xx: delivered, signed with the subscription secret and a stable webhook-id; attempt and work row closed", async () => {
		const { eventId, routeWorkId } = await ingest("msg_deliver_ok")
		await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, routeWorkId))
		const [work] = await deliveryWork(eventId)
		const transport = scripted(() => ok(204))
		expect(await Effect.runPromise(deliverOnce(depsWith(transport.send), options, work!.work_id))).toBe("Delivered")
		const request = transport.requests[0]!
		expect(request.signedHeaders["webhook-id"]).toBe(work!.delivery_id)
		const ref = Object.keys(subscriptionSecrets).find((k) => request.url.includes(`h${k.slice(-1)}.`))!
		expect(() => new Webhook(subscriptionSecrets[ref]!).verify(request.body, { ...request.signedHeaders })).not.toThrow()
		expect(JSON.parse(request.body)).toMatchObject({ specversion: "1.0", id: eventId, type: "com.resend.email.delivered" })
		const [row] =
			await sql`select d.state, a.outcome, a.http_status, (select completed_at is not null from outbox where id = ${work!.work_id}) as closed from deliveries d join delivery_attempts a on a.delivery_id = d.id where d.id = ${work!.delivery_id}`
		expect(row).toEqual({ state: "delivered", outcome: "delivered", http_status: 204, closed: true })
	})

	test("temporary failure → retrying with a future due time and a next-generation work row; permanent → dead_letter", async () => {
		const { eventId, routeWorkId } = await ingest("msg_deliver_fail")
		await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, routeWorkId))
		const [w1, w2] = await deliveryWork(eventId)
		expect(await Effect.runPromise(deliverOnce(depsWith(scripted(() => ok(503)).send), options, w1!.work_id))).toBe("Retry")
		const [retrying] = await sql`select state, due_at > now() as future, generation from deliveries where id = ${w1!.delivery_id}`
		expect(retrying).toEqual({ state: "retrying", future: true, generation: 2 })
		const [next] =
			await sql`select count(*)::int as n from outbox where kind = 'deliver' and entity_id = ${w1!.delivery_id} and generation = 2 and completed_at is null`
		expect(next.n).toBe(1)
		expect(await Effect.runPromise(deliverOnce(depsWith(scripted(() => ok(410)).send), options, w2!.work_id))).toBe("DeadLetter")
		const [dead] = await sql`select state, last_error_code from deliveries where id = ${w2!.delivery_id}`
		expect(dead).toEqual({ state: "dead_letter", last_error_code: "destination_gone" })
	})

	test("two competing workers cannot both claim an unexpired delivery", async () => {
		const { eventId, routeWorkId } = await ingest("msg_compete")
		await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, routeWorkId))
		const [work] = await deliveryWork(eventId)
		const claims = await Promise.all(
			Array.from({ length: 5 }, () => Effect.runPromise(claimDelivery(db, { workId: work!.work_id, now: new Date(), leaseMs: 30_000 }))),
		)
		expect(claims.filter((c) => c._tag === "Claimed")).toHaveLength(1)
	})

	test("an expired claim becomes an uncertain attempt; the stale lease token can no longer change anything", async () => {
		const { eventId, routeWorkId } = await ingest("msg_stale")
		await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, routeWorkId))
		const [work] = await deliveryWork(eventId)
		const claim = await Effect.runPromise(claimDelivery(db, { workId: work!.work_id, now: new Date(), leaseMs: 30_000 }))
		if (claim._tag !== "Claimed") throw new Error("expected claim")
		await sql`update deliveries set lease_until = now() - interval '1 second' where id = ${claim.deliveryId}`
		expect(await Effect.runPromise(recoverExpiredLeases(db, { now: new Date(), maxAttempts: 6 }))).toEqual({ retried: 1, deadLettered: 0 })
		const [attempt] = await sql`select outcome, error_code from delivery_attempts where delivery_id = ${claim.deliveryId}`
		expect(attempt).toEqual({ outcome: "uncertain", error_code: "lease_expired" })
		const late = await Effect.runPromise(
			recordDeliveryOutcome(db, { workId: work!.work_id, claim, result: ok(204), decision: { _tag: "Delivered" }, now: new Date() }),
		)
		expect(late.status).toBe("stale_lease")
		const [state] = await sql`select state from deliveries where id = ${claim.deliveryId}`
		expect(state.state).toBe("retrying")
		// Recovery keeps the same stable message id: the next claim continues as attempt 2.
		const reclaim = await Effect.runPromise(claimDelivery(db, { workId: work!.work_id, now: new Date(), leaseMs: 30_000 }))
		expect(reclaim._tag === "Claimed" && reclaim.attempt).toBe(2)
	})

	test("a paused subscription starts no new attempt", async () => {
		const { eventId, routeWorkId } = await ingest("msg_paused")
		await Effect.runPromise(routeOnce(depsWith(scripted(() => ok(204)).send), options, routeWorkId))
		const [work] = await deliveryWork(eventId)
		await Effect.runPromise(setSubscriptionEnabled(db, { subscriptionId: work!.subscription_id, enabled: false, actor: "t" }))
		const transport = scripted(() => ok(204))
		expect(await Effect.runPromise(deliverOnce(depsWith(transport.send), options, work!.work_id))).toBe("Waiting")
		expect(transport.requests).toHaveLength(0)
		const [attempts] = await sql`select count(*)::int as n from delivery_attempts where delivery_id = ${work!.delivery_id}`
		expect(attempts.n).toBe(0)
		await Effect.runPromise(setSubscriptionEnabled(db, { subscriptionId: work!.subscription_id, enabled: true, actor: "t" }))
	})
})

describe("WG-021/023/024 relay, Redis loss and shutdown", () => {
	const redis = new RedisClient(REDIS_URL)
	const prefixes: string[] = []
	afterAll(async () => {
		for (const prefix of prefixes) {
			const keys = (await redis.send("KEYS", [`${prefix}*`])) as string[]
			if (keys.length) await redis.send("DEL", keys)
		}
		redis.close()
	})

	const startWorker = (send: WorkerDeps["send"], overrides: Partial<WorkerOptions["relay"]> = {}) => {
		const prefix = `wg-worker-test:${crypto.randomUUID()}:`
		prefixes.push(prefix)
		const layer = queueLayer(REDIS_URL, { prefix, pollInterval: "15 seconds" })
		const program = runWorker(depsWith(send), { ...options, relay: { ...options.relay, ...overrides } }).pipe(
			Effect.scoped,
			Effect.provide(layer),
		)
		return Effect.runFork(program)
	}

	test("end to end: relay → Redis → routing → delivery", async () => {
		const fiber = startWorker(scripted(() => ok(204)).send)
		const { eventId } = await ingest("msg_e2e")
		expect(await waitFor(async () => (await deliveredCount(eventId)) === 3)).toBe(true)
		await Effect.runPromise(Fiber.interrupt(fiber))
	})

	test("work lost in Redis after publication, or before it (crashed relay), is re-offered and runs", async () => {
		// Lost after publication: marked published, but never actually in Redis.
		const lostAfter = await ingest("msg_lost_after")
		const claimed = await Effect.runPromise(claimOutboxForRelay(db, { now: soon(), limit: 100, leaseMs: 2_000 }))
		await Effect.runPromise(
			markPublished(db, {
				workIds: claimed.items.map((i) => i.workId),
				relayToken: claimed.relayToken,
				now: new Date(),
				redispatchAfterMs: 300,
			}),
		)
		// Lost before publication: a relay claimed it (lease) and crashed.
		const lostBefore = await ingest("msg_lost_before")
		await Effect.runPromise(claimOutboxForRelay(db, { now: soon(), limit: 100, leaseMs: 300 }))
		await Bun.sleep(400)
		const fiber = startWorker(scripted(() => ok(204)).send, { redispatchAfterMs: 300 })
		expect(
			await waitFor(async () => (await deliveredCount(lostAfter.eventId)) === 3 && (await deliveredCount(lostBefore.eventId)) === 3),
		).toBe(true)
		const [version] = await sql`select dispatch_version from outbox where id = ${lostAfter.routeWorkId}`
		expect(version.dispatch_version).toBeGreaterThanOrEqual(2) // re-offered under a new dispatch version
		await Effect.runPromise(Fiber.interrupt(fiber))
	})

	test("shutdown with an in-flight request leaves a committed outcome", async () => {
		let inFlight = 0
		const slow = scripted(async () => {
			inFlight++
			await Bun.sleep(800)
			return ok(204)
		})
		const fiber = startWorker(slow.send)
		const { eventId } = await ingest("msg_shutdown")
		expect(await waitFor(async () => inFlight > 0)).toBe(true)
		const interrupted = await Effect.runPromise(Effect.exit(Fiber.interrupt(fiber)))
		expect(Exit.isSuccess(interrupted)).toBe(true)
		const states = (await sql`select state from deliveries where event_id = ${eventId}`).map((r: { state: string }) => r.state)
		// Every started request committed its outcome; nothing is left half-done (no processing without a lease to recover).
		expect(states.filter((s: string) => s === "delivered").length).toBe(inFlight)
		expect(states.every((s: string) => s === "delivered" || s === "pending")).toBe(true)
	})

	test("supervised loops: a failing transport never stops the worker", async () => {
		const failing = scripted(() => {
			throw new Error("boom")
		})
		const fiber = startWorker((request) => failing.send(request).pipe(Effect.orDie))
		const { eventId } = await ingest("msg_supervised")
		expect(await waitFor(async () => failing.requests.length >= 1)).toBe(true)
		await Bun.sleep(300)
		expect(fiber.pollUnsafe()).toBeUndefined() // still running
		await Effect.runPromise(Fiber.interrupt(fiber))
		expect(eventId).toBeDefined()
	})
})

test("WG-018 encrypted audio and transcripts reach only their owner, retries and unowned failures create no extra deliveries", async () => {
	const el = makeElevenLabsAdapter()
	const accountId = await run(
		ensureProviderAccount(db, { orgId: source.orgId, environment: "production", provider: "elevenlabs", externalAccountRef: "workspace" }),
	)
	const src = await run(createSource(db, { providerAccountId: accountId, secretRef: "el/test", actor: "t" }))
	await run(grantResource(db, { accountId, appId: appA, resourceKind: "agent", externalId: "agent_1", actor: "t" }))
	await Promise.all(
		[appA, appB].map(async (appId) => {
			const destinationId = await run(createDestination(db, { appId, approvedHost: "el.example", actor: "t" }))
			await run(setDestinationLimits(db, destinationId, UNLIMITED))
			await run(
				createSubscription(db, {
					appId,
					sourceId: src.id,
					destinationId,
					url: "https://el.example/hook",
					secretRef: "sub/a1",
					filter: { eventTypes: ["*"], where: [] },
					actor: "t",
				}),
			)
		}),
	)
	const transport = scripted(() => ok(204))
	const deps = { ...depsWith(transport.send), registry: makeProviderRegistry([el]) }
	const timestamp = Math.floor(Date.now() / 1000)
	const receive = async (type: string, fields: Record<string, unknown>) => {
		const body = new TextEncoder().encode(
			JSON.stringify({ type, event_timestamp: timestamp, data: { agent_id: "agent_1", conversation_id: "conv_1", ...fields } }),
		)
		const signature = createHmac("sha256", "key")
			.update(timestamp + ".")
			.update(body)
			.digest("hex")
		const verified = await run(
			el
				.verify(
					{ body, headers: new Headers({ "elevenlabs-signature": "t=" + timestamp + ",v0=" + signature }), receivedAt: new Date() },
					src,
				)
				.pipe(Effect.provide(memorySecretStoreLayer({ "el/test": ["key"] }))),
		)
		const outcome = await run(el.normalize(verified, src))
		expect(outcome._tag).toBe("Normalized")
		const payload = await run(payloads.put(body, { scope: src.id + ":" + verified.externalKey }))
		const accepted = await run(
			acceptEvent(db, {
				source: src,
				verified,
				outcome,
				receivedAt: new Date(),
				rawDigest: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
				payload,
			}),
		)
		if (accepted._tag === "Accepted") {
			const [work] = await sql`select id from outbox where entity_id=${accepted.eventId} and kind='route_event'`
			await run(routeOnce(deps, options, work.id))
		}
		return accepted
	}
	const audio = { full_audio: "YWJj".repeat(70000) }
	const recording = await receive("post_call_audio", audio)
	const transcript = await receive("post_call_transcription", { transcript: [{ role: "user", message: "private phrase" }] })
	expect(recording.eventId).not.toBe(transcript.eventId)
	expect((await receive("post_call_audio", audio))._tag).toBe("Duplicate")
	// The two deliveries share a destination. Serialize claims to avoid racing their
	// admission timestamps. Concurrent rate admission has its own isolation tests.
	const checkDelivery = async (eventId: string) => {
		const rows = await deliveryWork(eventId)
		expect(rows.map((r) => r.app_id)).toEqual([appA])
		const [row] = await sql`select body,body_ref from deliveries where event_id=${eventId}`
		expect(row.body).toBeNull()
		expect(row.body_ref).toMatch(/^[a-f0-9]{40}$/)
		expect(await run(deliverOnce(deps, options, rows[0]!.work_id))).toBe("Delivered")
	}
	await checkDelivery(recording.eventId)
	await checkDelivery(transcript.eventId)
	expect(transport.requests.map((r) => JSON.parse(r.body).data)).toEqual(
		expect.arrayContaining([
			expect.objectContaining(audio),
			expect.objectContaining({ transcript: [{ role: "user", message: "private phrase" }] }),
		]),
	)
	const failure = await receive("call_initiation_failure", { agent_id: "unmapped", conversation_id: "conv_2", failure_reason: "busy" })
	expect(await deliveryWork(failure.eventId)).toHaveLength(0)
	expect((await sql`select routing_state from events where id=${failure.eventId}`)[0].routing_state).toBe("quarantined")
	expect(logs.join("")).not.toContain("private phrase")
})

test("suspension blocks new subscriptions from matching and prevents already queued sends", async () => {
	const transport = scripted(() => ok(204))
	const deps = depsWith(transport.send)
	const before = await ingest("msg_before_suspend")
	await run(routeOnce(deps, options, before.routeWorkId))
	const [queued] = await deliveryWork(before.eventId)
	expect(queued).toBeDefined()
	await sql`update applications set status='suspended' where id=${appA}`
	try {
		const during = await ingest("msg_during_suspend")
		expect(await run(routeOnce(deps, options, during.routeWorkId))).toEqual({ _tag: "Routed", deliveries: 0, state: "ignored" })
		expect(await run(deliverOnce(deps, options, queued!.work_id))).toBe("Waiting")
		expect(transport.requests).toHaveLength(0)
	} finally {
		await sql`update applications set status='active' where id=${appA}`
	}
})
