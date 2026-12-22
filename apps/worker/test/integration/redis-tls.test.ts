/**
 * WG-037 (AIR-1871) "Upstash TLS disconnect": the worker talks to Redis over TLS with certificate verification
 * (rediss://, like Upstash) through a proxy that the test can cut. Upstash refuses CLIENT KILL, so the
 * disconnect is injected at the network layer instead: every TLS connection is dropped abruptly, new ones are
 * refused for a while, and events keep arriving meanwhile.
 *
 * Invariants: durable work is retained (every accepted event is delivered exactly once after recovery), the
 * worker keeps running (no loop dies), and it genuinely reconnects.
 */
import { SQL, type Socket } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Fiber, Redacted } from "effect"
import type { ExternalKey, SourceRecord } from "@webhook-gateway/contracts"
import { type DeliveryRequest, makeProviderRegistry, makeTokenIssuer, type TransportResult } from "@webhook-gateway/core"
import {
	acceptEvent,
	createDestination,
	createSource,
	createSubscription,
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	grantResource,
	importPayloadKeys,
	makePayloadStore,
	runMigrations,
	setDestinationLimits,
} from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { queueLayer } from "@webhook-gateway/queue"
import { generateSigningSecret } from "@webhook-gateway/security"
import { createFreshDatabase, emailEvent } from "@webhook-gateway/testing"
import { runWorker, type WorkerDeps, type WorkerOptions } from "../../src/worker.ts"

const TLS_DIR = join(import.meta.dir, "..", ".tls")
const upstream = new URL(process.env.REDIS_URL ?? "redis://127.0.0.1:6379")
const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)
const adapter = makeResendAdapter()

/** TLS-terminating TCP proxy in front of Redis that can drop and refuse connections on demand. */
const makeProxy = () => {
	type State = { up?: Socket<undefined>; pending: Uint8Array[]; closed: boolean }
	const clients = new Set<Socket<State>>()
	let refusing = false
	let accepted = 0
	const server = Bun.listen<State>({
		hostname: "127.0.0.1",
		port: 0,
		tls: { key: Bun.file(join(TLS_DIR, "key.pem")), cert: Bun.file(join(TLS_DIR, "cert.pem")) },
		socket: {
			open(socket) {
				socket.data = { pending: [], closed: false }
				if (refusing) {
					socket.terminate()
					return
				}
				accepted++
				clients.add(socket)
				void Bun.connect<undefined>({
					hostname: upstream.hostname,
					port: Number(upstream.port || 6379),
					socket: {
						data: (_up, chunk) => void socket.write(chunk),
						close: () => void socket.end(),
						error: () => void socket.end(),
					},
				}).then((up) => {
					if (socket.data.closed) return void up.end()
					socket.data.up = up
					for (const chunk of socket.data.pending) up.write(chunk)
					socket.data.pending = []
				})
			},
			data(socket, chunk) {
				if (socket.data.up) socket.data.up.write(chunk)
				else socket.data.pending.push(new Uint8Array(chunk))
			},
			close(socket) {
				socket.data.closed = true
				clients.delete(socket)
				socket.data.up?.end()
			},
			error(socket) {
				socket.data.closed = true
				clients.delete(socket)
				socket.data.up?.end()
			},
		},
	})
	return {
		url: `rediss://127.0.0.1:${server.port}`,
		/** Drops every live TLS connection abruptly (no TLS close_notify, no Redis QUIT). */
		cut: () => {
			for (const socket of clients) {
				socket.data.up?.terminate()
				socket.terminate()
			}
			clients.clear()
		},
		refuse: (on: boolean) => {
			refusing = on
		},
		get accepted() {
			return accepted
		},
		stop: () => server.stop(true),
	}
}

const waitUntil = async (check: () => Promise<boolean>, timeoutMs = 30_000) => {
	const end = Date.now() + timeoutMs
	while (Date.now() < end) {
		if (await check()) return true
		await Bun.sleep(100)
	}
	return false
}

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
let payloadDir: string
let proxy: ReturnType<typeof makeProxy>

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await run(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 20 })
	payloadDir = await mkdtemp(join(tmpdir(), "wg037-tls-"))
	proxy = makeProxy()
})

afterAll(async () => {
	proxy?.stop()
	await sql?.close()
	await fresh?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

test("a TLS Redis disconnect mid-run loses no committed work and the worker recovers by itself", async () => {
	const db = drizzle({ client: sql })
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
	const source: SourceRecord = await run(createSource(db, { providerAccountId: accountId, secretRef: "resend/prod", actor: "t" }))
	const emailId = crypto.randomUUID()
	await run(grantResource(db, { accountId, appId, resourceKind: "email", externalId: emailId, actor: "t" }))
	const destination = await run(createDestination(db, { appId, approvedHost: "hooks.agt.example", actor: "t" }))
	await run(setDestinationLimits(db, destination, { maxConcurrency: 1_000, ratePerSecond: 100_000, failureThreshold: 1_000_000 }))
	const secret = generateSigningSecret()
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

	let counter = 0
	const ingest = async () => {
		const key = `msg_tls_${++counter}` as ExternalKey
		const body = new TextEncoder().encode(emailEvent("email.delivered", emailId))
		const verified = { externalKey: key, signedAt: new Date(), body }
		await run(
			acceptEvent(db, {
				source,
				verified,
				outcome: await run(adapter.normalize(verified, source)),
				receivedAt: new Date(),
				rawDigest: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
				payload: await run(payloads.put(body, { scope: `${source.id}:${key}` })),
			}),
		)
	}

	const sends = new Map<string, number>()
	const logs: string[] = []
	const deps: WorkerDeps = {
		db,
		payloads,
		registry: makeProviderRegistry([adapter]),
		issuer: await run(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32)))),
		signingSecrets: () => Effect.succeed([Redacted.make(secret)]),
		send: (request: DeliveryRequest) =>
			Effect.sync((): TransportResult => {
				const id = request.signedHeaders["webhook-id"]
				sends.set(id, (sends.get(id) ?? 0) + 1)
				return { _tag: "Response", status: 204, retryAfter: undefined, bodyBytesRead: 0, durationMs: 1 }
			}),
		log: (line) => logs.push(line),
		random: () => 0.5,
	}
	const options: WorkerOptions = {
		relay: { pollMs: 50, batch: 100, leaseMs: 1_000, redispatchAfterMs: 1_500 },
		routing: { concurrency: 2 },
		delivery: { concurrency: 4, leaseMs: 5_000, maxAttempts: 6 },
		recovery: { intervalMs: 250, stalledAfterMs: 60_000 },
	}
	const delivered = async () => {
		const [row] = await sql`select count(*)::int as n from deliveries where state = 'delivered'`
		return row.n as number
	}

	for (let i = 0; i < 10; i++) await ingest()
	const prefix = `wg037-tls:${crypto.randomUUID()}:`
	const worker = Effect.runFork(
		runWorker(deps, options).pipe(Effect.scoped, Effect.provide(queueLayer(proxy.url, { prefix, pollInterval: "200 millis" }))),
	)
	expect(await waitUntil(async () => (await delivered()) >= 3)).toBe(true)
	const connectionsBefore = proxy.accepted

	// Outage: drop every TLS connection and refuse reconnects for 3 seconds; events keep being accepted.
	proxy.refuse(true)
	proxy.cut()
	for (let i = 0; i < 10; i++) await ingest()
	await Bun.sleep(3_000)
	// The outage was real: nothing accepted during it could be dispatched while Redis was unreachable.
	expect(await delivered()).toBeLessThanOrEqual(10)
	proxy.refuse(false)
	// A second, short blip right after recovery.
	await Bun.sleep(500)
	proxy.cut()
	for (let i = 0; i < 10; i++) await ingest()

	expect(await waitUntil(async () => (await delivered()) === 30, 45_000)).toBe(true)
	const [open] = await sql`select count(*)::int as n from outbox where completed_at is null`
	expect(open.n).toBe(0)
	// Exactly one HTTP request per delivery: the outage caused no duplicate sends.
	expect(sends.size).toBe(30)
	expect([...sends.values()].every((n) => n === 1)).toBe(true)
	// It really reconnected over TLS, and the worker survived the outage (its fiber is still running).
	expect(proxy.accepted).toBeGreaterThan(connectionsBefore)
	expect(worker.pollUnsafe()).toBeUndefined()
	await run(Fiber.interrupt(worker))
}, 90_000)
