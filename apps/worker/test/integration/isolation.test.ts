/**
 * WG-028 (AIR-1865) acceptance: destination isolation, rate limits and circuit breaker.
 *  - deterministic claim-level checks (explicit clocks): GCRA slots, concurrency cap, breaker transitions;
 *  - two worker replicas sharing one Redis queue respect per-destination concurrency and rate;
 *  - a permanently failing destination does not hold back a healthy one, and stops consuming HTTP attempts.
 */
import { SQL } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Fiber, Redacted } from "effect"
import type { ExternalKey, SourceRecord } from "@webhook-gateway/contracts"
import { type DeliveryRequest, makeProviderRegistry, makeTokenIssuer, type TransportResult } from "@webhook-gateway/core"
import {
	acceptEvent,
	type ClaimResult,
	claimDelivery,
	createDestination,
	createSource,
	createSubscription,
	type DestinationLimitsInput,
	destinationHealth,
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	grantResource,
	importPayloadKeys,
	makePayloadStore,
	recordDeliveryOutcome,
	runMigrations,
	setDestinationLimits,
} from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { queueLayer } from "@webhook-gateway/queue"
import { generateSigningSecret } from "@webhook-gateway/security"
import { createFreshDatabase, emailEvent } from "@webhook-gateway/testing"
import { routeOnce, runWorker, type WorkerDeps, type WorkerOptions } from "../../src/worker.ts"

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379"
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

/** Per-host transport behaviour, plus a record of every request start/end. */
type Behaviour = { status: number; delayMs?: number }
const behaviours = new Map<string, Behaviour>()
const calls: Array<{ host: string; replica: string; start: number; end: number }> = []
const transportFor = (replica: string) => (request: DeliveryRequest) =>
	Effect.promise(async (): Promise<TransportResult> => {
		const host = new URL(request.url).hostname
		const behaviour = behaviours.get(host) ?? { status: 204 }
		const start = performance.now()
		if (behaviour.delayMs) await Bun.sleep(behaviour.delayMs)
		calls.push({ host, replica, start, end: performance.now() })
		return { _tag: "Response", status: behaviour.status, retryAfter: undefined, bodyBytesRead: 0, durationMs: behaviour.delayMs ?? 1 }
	})
const logs: string[] = []
const depsFor = (replica: string): WorkerDeps => ({
	db,
	payloads,
	registry,
	issuer,
	signingSecrets: (ref) => Effect.succeed(secrets[ref] ? [Redacted.make(secrets[ref]!)] : []),
	send: transportFor(replica),
	log: (line) => logs.push(line),
	random: () => 0.5,
})
const fast: WorkerOptions = {
	relay: { pollMs: 25, batch: 100, leaseMs: 5_000, redispatchAfterMs: 10_000 },
	routing: { concurrency: 2 },
	delivery: { concurrency: 8, leaseMs: 30_000, maxAttempts: 6, busyRecheckMs: 100 },
	recovery: { intervalMs: 1_000, stalledAfterMs: 60_000 },
}

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await run(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 30 })
	db = drizzle({ client: sql })
	payloadDir = await mkdtemp(join(tmpdir(), "wg028-"))
	payloads = makePayloadStore({
		keys: await importPayloadKeys([`k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`]),
		directory: payloadDir,
		minFreeBytes: 0,
	})
	orgId = await run(ensureOrganization(db, "Acme"))
})

afterAll(async () => {
	await sql?.close()
	await fresh?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

/** An isolated scenario: its own app, provider account, source, email id and destinations. */
const scenario = async (name: string, destinations: ReadonlyArray<{ host: string; limits: DestinationLimitsInput }>) => {
	const appId = await run(ensureApplication(db, { orgId, environment: "production", slug: name }))
	const accountId = await run(ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: name }))
	const source: SourceRecord = await run(createSource(db, { providerAccountId: accountId, secretRef: `resend/${name}`, actor: "t" }))
	const emailId = crypto.randomUUID()
	await run(grantResource(db, { accountId, appId, resourceKind: "email", externalId: emailId, actor: "t" }))
	const destinationIds: Record<string, string> = {}
	for (const { host, limits } of destinations) {
		secrets[`sub/${host}`] = generateSigningSecret()
		const destination = await run(createDestination(db, { appId, approvedHost: host, actor: "t" }))
		await run(setDestinationLimits(db, destination, limits))
		await run(
			createSubscription(db, {
				appId,
				sourceId: source.id,
				destinationId: destination,
				url: `https://${host}/hook`,
				secretRef: `sub/${host}`,
				filter: { eventTypes: ["*"], where: [] },
				actor: "t",
			}),
		)
		destinationIds[host] = destination
	}
	let n = 0
	const ingest = async () => {
		const key = `${name}_${++n}` as ExternalKey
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
		return { eventId: accepted.eventId, routeWorkId: work.id as string }
	}
	return { destinationIds, ingest }
}

/** Routes an event synchronously and returns its open delivery work rows by destination host. */
const routed = async (event: { eventId: string; routeWorkId: string }) => {
	await run(routeOnce(depsFor("sync"), fast, event.routeWorkId))
	const rows = await sql`
		select o.id as work_id, d.id as delivery_id, dst.approved_host as host
		from outbox o
		join deliveries d on d.id = o.entity_id
		join subscription_versions sv on sv.id = d.subscription_version_id
		join destinations dst on dst.id = sv.destination_id
		where o.kind = 'deliver' and o.completed_at is null and d.event_id = ${event.eventId}`
	return rows as Array<{ work_id: string; delivery_id: string; host: string }>
}
const openWork = async (deliveryId: string) => {
	const [row] = await sql`select id, available_at from outbox where kind = 'deliver' and entity_id = ${deliveryId} and completed_at is null`
	return row as { id: string; available_at: Date }
}
const attemptCount = async (deliveryId: string) => {
	const [row] = await sql`select attempt_count from deliveries where id = ${deliveryId}`
	return row.attempt_count as number
}
const waitUntil = async (check: () => Promise<boolean>, timeoutMs = 20_000) => {
	const end = Date.now() + timeoutMs
	while (Date.now() < end) {
		if (await check()) return true
		await Bun.sleep(50)
	}
	return false
}
const delivered = async (hosts: ReadonlyArray<string>) => {
	const [row] = await sql`
		select count(*)::int as n from deliveries d
		join subscription_versions sv on sv.id = d.subscription_version_id
		join destinations dst on dst.id = sv.destination_id
		where dst.approved_host = any(${hosts}) and d.state = 'delivered'`
	return row.n as number
}
const maxInFlight = (host: string) => {
	const edges = calls
		.flatMap((c) =>
			c.host === host
				? [
						{ at: c.start, d: 1 },
						{ at: c.end, d: -1 },
					]
				: [],
		)
		.toSorted((a, b) => a.at - b.at || a.d - b.d)
	let current = 0
	let max = 0
	for (const edge of edges) {
		current += edge.d
		max = Math.max(max, current)
	}
	return max
}
const ok = (status: number): TransportResult => ({ _tag: "Response", status, retryAfter: undefined, bodyBytesRead: 0, durationMs: 1 })

describe("WG-028 claim-level limits (deterministic clocks)", () => {
	test("rate: deferred deliveries reserve evenly spaced slots and consume no attempt", async () => {
		const s = await scenario("rate-det", [{ host: "rate-det.example", limits: { ratePerSecond: 1, maxConcurrency: 100 } }])
		const work = [await routed(await s.ingest()), await routed(await s.ingest()), await routed(await s.ingest())].map((w) => w[0]!)
		const now = new Date()
		const claims: Array<ClaimResult> = []
		for (const w of work) claims.push(await run(claimDelivery(db, { workId: w.work_id, now, leaseMs: 30_000 })))
		expect(claims.map((c) => c._tag)).toEqual(["Claimed", "Waiting", "Waiting"])
		expect(claims.map((c) => (c._tag === "Waiting" ? c.reason : null))).toEqual([null, "rate_limited", "rate_limited"])
		expect(claims.map((c) => (c._tag === "Waiting" ? c.recheckAt!.getTime() - now.getTime() : 0))).toEqual([0, 1_000, 2_000])
		expect(await attemptCount(work[1]!.delivery_id)).toBe(0)
		expect(await attemptCount(work[2]!.delivery_id)).toBe(0)

		// The deferred delivery returns at its reserved slot and is admitted without being charged again.
		const next = await openWork(work[1]!.delivery_id)
		expect(next.available_at.getTime() - now.getTime()).toBe(1_000)
		const early = await run(claimDelivery(db, { workId: next.id, now: new Date(now.getTime() + 500), leaseMs: 30_000 }))
		expect(early._tag === "Waiting" && early.reason).toBe("rate_limited")
		const onTime = await run(
			claimDelivery(db, { workId: (await openWork(work[1]!.delivery_id)).id, now: new Date(now.getTime() + 1_000), leaseMs: 30_000 }),
		)
		expect(onTime._tag === "Claimed" && onTime.attempt).toBe(1)
		// Slot 3 (t+2s) was not reassigned: the next unreserved slot is t+3s.
		const third = await run(
			claimDelivery(db, { workId: (await openWork(work[2]!.delivery_id)).id, now: new Date(now.getTime() + 2_000), leaseMs: 30_000 }),
		)
		expect(third._tag).toBe("Claimed")
	})

	test("concurrency: claims beyond the per-destination cap are deferred until a slot frees", async () => {
		const s = await scenario("conc-det", [{ host: "conc-det.example", limits: { ratePerSecond: 1_000, maxConcurrency: 2 } }])
		const work: Array<{ work_id: string; delivery_id: string; host: string }> = []
		for (let i = 0; i < 3; i++) work.push((await routed(await s.ingest()))[0]!)
		const now = new Date()
		// Sequential, 10ms apart, so the (no-burst) 1000/s rate schedule never defers them: only concurrency does.
		// Truly parallel claims across replicas are covered by the replica test below.
		const claims: Array<ClaimResult> = []
		for (const [i, w] of work.entries())
			claims.push(
				await run(claimDelivery(db, { workId: w.work_id, now: new Date(now.getTime() + i * 10), leaseMs: 30_000, busyRecheckMs: 1_000 })),
			)
		expect(claims.filter((c) => c._tag === "Claimed")).toHaveLength(2)
		const waiting = claims.find((c) => c._tag === "Waiting")
		expect(waiting?._tag === "Waiting" && waiting.reason).toBe("destination_busy")

		// Finishing one in-flight request frees a slot for the deferred delivery.
		const first = claims.find((c) => c._tag === "Claimed")!
		if (first._tag !== "Claimed") throw new Error("expected claim")
		const firstWork = work.find((w) => w.delivery_id === first.deliveryId)!
		await run(recordDeliveryOutcome(db, { workId: firstWork.work_id, claim: first, result: ok(204), decision: { _tag: "Delivered" }, now }))
		const deferred = work.find((w) => !claims.some((c) => c._tag === "Claimed" && c.deliveryId === w.delivery_id))!
		const retry = await run(
			claimDelivery(db, { workId: (await openWork(deferred.delivery_id)).id, now: new Date(now.getTime() + 2_000), leaseMs: 30_000 }),
		)
		expect(retry._tag === "Claimed" && retry.attempt).toBe(1)
	})

	test("breaker: opens after consecutive failures, defers without attempts, probes once when half-open, closes on success", async () => {
		const s = await scenario("brk-det", [
			{ host: "brk-det.example", limits: { ratePerSecond: 1_000, maxConcurrency: 10, failureThreshold: 2, coolDownMs: 1_000 } },
		])
		const work: Array<{ work_id: string; delivery_id: string; host: string }> = []
		for (let i = 0; i < 5; i++) work.push((await routed(await s.ingest()))[0]!)
		const destinationId = s.destinationIds["brk-det.example"]!
		const t0 = Date.now()
		const at = (ms: number) => new Date(t0 + ms)
		const fail = async (w: (typeof work)[number], now: Date) => {
			const claim = await run(claimDelivery(db, { workId: w.work_id, now, leaseMs: 30_000 }))
			if (claim._tag !== "Claimed") throw new Error(`expected claim, got ${claim._tag}`)
			return run(
				recordDeliveryOutcome(db, {
					workId: w.work_id,
					claim,
					result: ok(503),
					decision: {
						_tag: "Retry",
						nextAttempt: 2,
						dueAt: new Date(now.getTime() + 60_000),
						reason: "server_error",
						honoredRetryAfter: false,
					} as never,
					now,
				}),
			)
		}
		expect((await fail(work[0]!, at(0))).breaker).toBeUndefined()
		expect((await fail(work[1]!, at(10))).breaker).toBe("opened")
		expect((await run(destinationHealth(db, destinationId))).breakerState).toBe("open")

		// While open: deferred until the cool-down ends, no attempt started.
		const blocked = await run(claimDelivery(db, { workId: work[2]!.work_id, now: at(20), leaseMs: 30_000, random: () => 0 }))
		expect(blocked._tag === "Waiting" && blocked.reason).toBe("breaker_open")
		expect(blocked._tag === "Waiting" && blocked.recheckAt!.getTime()).toBe(t0 + 10 + 1_000)
		expect(await attemptCount(work[2]!.delivery_id)).toBe(0)

		// After the cool-down: exactly one half-open probe at a time.
		const probe = await run(claimDelivery(db, { workId: (await openWork(work[2]!.delivery_id)).id, now: at(1_100), leaseMs: 30_000 }))
		expect(probe._tag).toBe("Claimed")
		expect((await run(destinationHealth(db, destinationId))).breakerState).toBe("half_open")
		const second = await run(claimDelivery(db, { workId: work[3]!.work_id, now: at(1_110), leaseMs: 30_000 }))
		expect(second._tag === "Waiting" && second.reason).toBe("destination_busy")
		if (probe._tag !== "Claimed") throw new Error("expected probe")
		const closed = await run(
			recordDeliveryOutcome(db, {
				workId: (await sql`select id from outbox where entity_id = ${probe.deliveryId} and completed_at is null`)[0].id,
				claim: probe,
				result: ok(204),
				decision: { _tag: "Delivered" },
				now: at(1_200),
			}),
		)
		expect(closed.breaker).toBe("closed")
		expect(await run(destinationHealth(db, destinationId))).toEqual({ breakerState: "closed", consecutiveFailures: 0, openUntil: null })
		const after = await run(claimDelivery(db, { workId: work[4]!.work_id, now: at(1_300), leaseMs: 30_000 }))
		expect(after._tag).toBe("Claimed")
	})
})

describe("WG-028 worker replicas", () => {
	test("two replicas sharing one queue respect per-destination concurrency and rate limits", async () => {
		const s = await scenario("replicas", [
			{ host: "conc.example", limits: { maxConcurrency: 3, ratePerSecond: 1_000 } },
			{ host: "rate.example", limits: { maxConcurrency: 100, ratePerSecond: 5 } },
		])
		behaviours.set("conc.example", { status: 204, delayMs: 250 })
		behaviours.set("rate.example", { status: 204 })
		const events = 12
		for (let i = 0; i < events; i++) await s.ingest()

		const prefix = `wg028:${crypto.randomUUID()}:`
		const layer = queueLayer(REDIS_URL, { prefix, pollInterval: "100 millis" })
		const replicas = ["a", "b"].map((replica) =>
			Effect.runFork(runWorker(depsFor(replica), fast).pipe(Effect.scoped, Effect.provide(layer))),
		)
		expect(await waitUntil(async () => (await delivered(["conc.example", "rate.example"])) === events * 2, 30_000)).toBe(true)
		await Promise.all(replicas.map((f) => run(Fiber.interrupt(f))))

		// Concurrency: never more than 3 in flight to conc.example across both replicas, and the cap was reached.
		expect(maxInFlight("conc.example")).toBe(3)
		// Rate: evenly spaced sends at 5/s. Sliding 1s windows allow one extra start for scheduling noise.
		const starts = calls
			.filter((c) => c.host === "rate.example")
			.map((c) => c.start)
			.toSorted((a, b) => a - b)
		const busiestWindow = Math.max(...starts.map((s0) => starts.filter((s1) => s1 >= s0 && s1 < s0 + 1_000).length))
		expect(busiestWindow).toBeLessThanOrEqual(6)
		expect(starts.at(-1)! - starts[0]!).toBeGreaterThanOrEqual(((events - 1) / 5) * 1_000 - 400)
		// Both replicas did real work.
		const replicaCounts = new Set(calls.filter((c) => c.host.endsWith(".example") && c.replica !== "sync").map((c) => c.replica))
		expect(replicaCounts).toEqual(new Set(["a", "b"]))
		// Every delivery took exactly one HTTP attempt: deferrals consumed none.
		const [attempts] = await sql`
			select count(*)::int as n from delivery_attempts a
			join deliveries d on d.id = a.delivery_id
			join subscription_versions sv on sv.id = d.subscription_version_id
			join destinations dst on dst.id = sv.destination_id
			where dst.approved_host in ('conc.example', 'rate.example')`
		expect(attempts.n).toBe(events * 2)
	}, 60_000)

	test("a permanently failing destination does not hold back a healthy one; the breaker bounds its attempts", async () => {
		const s = await scenario("breaker", [
			{ host: "down.example", limits: { maxConcurrency: 3, ratePerSecond: 1_000, failureThreshold: 3, coolDownMs: 1_000 } },
			{ host: "up.example", limits: { maxConcurrency: 3, ratePerSecond: 1_000 } },
		])
		behaviours.set("down.example", { status: 503, delayMs: 200 })
		behaviours.set("up.example", { status: 204, delayMs: 20 })
		const events = 20
		for (let i = 0; i < events; i++) await s.ingest()

		const layer = queueLayer(REDIS_URL, { prefix: `wg028:${crypto.randomUUID()}:`, pollInterval: "100 millis" })
		const started = Date.now()
		const worker = Effect.runFork(runWorker(depsFor("solo"), fast).pipe(Effect.scoped, Effect.provide(layer)))
		expect(await waitUntil(async () => (await delivered(["up.example"])) === events, 15_000)).toBe(true)
		const healthyElapsed = Date.now() - started
		// The healthy destination finished quickly despite its neighbour failing for the whole run.
		expect(healthyElapsed).toBeLessThan(10_000)
		await Bun.sleep(2_500)

		const downId = s.destinationIds["down.example"]!
		const health = await run(destinationHealth(db, downId))
		expect(["open", "half_open"]).toContain(health.breakerState)
		expect(logs.some((l) => l.includes('"circuit_opened"') && l.includes(downId))).toBe(true)
		// Attempts are bounded: the threshold plus at most one probe per cool-down period that has elapsed.
		const downCalls = calls.filter((c) => c.host === "down.example").length
		const elapsedS = (Date.now() - started) / 1_000
		expect(downCalls).toBeLessThanOrEqual(3 + 2 + Math.ceil(elapsedS))
		const [untouched] = await sql`
			select count(*)::int as n from deliveries d
			join subscription_versions sv on sv.id = d.subscription_version_id
			where sv.destination_id = ${downId} and d.attempt_count = 0 and d.state = 'pending'`
		expect(untouched.n).toBeGreaterThanOrEqual(events - downCalls)

		// The destination recovers: the next half-open probe succeeds, the breaker closes and the backlog drains.
		behaviours.set("down.example", { status: 204, delayMs: 20 })
		expect(await waitUntil(async () => (await run(destinationHealth(db, downId))).breakerState === "closed", 10_000)).toBe(true)
		expect(
			await waitUntil(async () => {
				const [row] = await sql`
					select count(*)::int as n from deliveries d
					join subscription_versions sv on sv.id = d.subscription_version_id
					where sv.destination_id = ${downId} and d.attempt_count = 0`
				return row.n === 0
			}, 15_000),
		).toBe(true)
		expect(logs.some((l) => l.includes('"circuit_closed"') && l.includes(downId))).toBe(true)
		await run(Fiber.interrupt(worker))
	}, 60_000)
})
