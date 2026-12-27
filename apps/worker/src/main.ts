/**
 * Worker composition root (WG-024): `bun run --cwd apps/worker start` (or via `bun run dev`).
 * Relay, routing, delivery and recovery loops against PostgreSQL (authoritative) and Redis (queue).
 * SIGTERM/SIGINT: stop taking work, let in-flight handlers commit (bounded by the HTTP timeout), then exit.
 */
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Cause, Duration, Effect, Fiber, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import { makeProviderRegistry, makeTokenIssuer, SecretStore } from "@webhook-gateway/core"
import {
	cleanupOrphanPayloadBlobs,
	cleanupOrphanPayloads,
	importPayloadKeys,
	makePayloadStore,
	makePostgresBlobBackend,
	openSql,
} from "@webhook-gateway/db"
import { makeElevenLabsAdapter } from "@webhook-gateway/provider-elevenlabs"
import { makeGitHubAdapter } from "@webhook-gateway/provider-github"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { queueLayer } from "@webhook-gateway/queue"
import { envSecretStoreLayer, fileSecretStoreLayer, SECRET_REFS } from "@webhook-gateway/security"
import { sendWebhook } from "./delivery/transport.ts"
import { runWorker } from "./worker.ts"

const log = (line: string) => process.stdout.write(`${line}\n`)
const fail = (message: string): never => {
	console.error(JSON.stringify({ level: "error", msg: message }))
	process.exit(1)
}

const configExit = await Effect.runPromiseExit(loadConfig(process.env, "worker"))
if (configExit._tag === "Failure") {
	const error = Cause.squash(configExit.cause)
	fail(error instanceof Error ? error.message : "invalid configuration")
}
const config = configExit._tag === "Success" ? configExit.value : fail("invalid configuration")

const secretLayer = config.secretStore.kind === "file" ? fileSecretStoreLayer(config.secretStore.path) : envSecretStoreLayer(process.env)
const resolve = (ref: string) =>
	Effect.gen(function* () {
		const store = yield* SecretStore
		return yield* store.resolve(ref)
	}).pipe(Effect.provide(secretLayer))
const requiredSecret = async (ref: string) => {
	const exit = await Effect.runPromiseExit(resolve(ref))
	return exit._tag === "Success"
		? exit.value.map((value) => Redacted.value(value))
		: fail(`required secret is not configured: ${ref} (see .env.example)`)
}

const payloadKeys = await importPayloadKeys(await requiredSecret(SECRET_REFS.payloadKeys)).catch(() =>
	fail("invalid payload encryption keys"),
)
const correlationKey = Buffer.from((await requiredSecret(SECRET_REFS.correlationKey))[0] ?? "", "base64")
if (correlationKey.byteLength < 32) fail("gateway correlation key must be base64 of at least 32 bytes")
const issuer = await Effect.runPromise(makeTokenIssuer(correlationKey))

const sql = openSql(Redacted.value(config.databaseUrl), {
	max: config.databasePoolMax,
	idleTimeout: 30,
	connectionTimeout: 3,
	ca: config.databaseCaCert,
})
const blobs = config.payloadStore === "postgres" ? makePostgresBlobBackend(sql) : undefined
let lastHeartbeat = 0
const deps = {
	onRelaySuccess: () => {
		if (!process.env.WORKER_HEARTBEAT_PATH || Date.now() - lastHeartbeat < 5000) return
		lastHeartbeat = Date.now()
		void Bun.write(process.env.WORKER_HEARTBEAT_PATH, String(lastHeartbeat)).catch(() =>
			log(JSON.stringify({ level: "warn", msg: "heartbeat write failed" })),
		)
	},
	db: drizzle({ client: sql }),
	payloads: makePayloadStore({ keys: payloadKeys, directory: config.payloadDirectory, ...(blobs ? { backend: blobs } : {}) }),
	registry: makeProviderRegistry([
		makeResendAdapter({ maxBodyBytes: config.limits.resendMaxBodyBytes }),
		makeElevenLabsAdapter({ maxBodyBytes: config.limits.elevenlabsMaxBodyBytes }),
		makeGitHubAdapter(),
	]),
	issuer,
	signingSecrets: resolve,
	send: (request: Parameters<typeof sendWebhook>[0]) => sendWebhook(request, { timeout: Duration.millis(config.delivery.timeoutMs) }),
	log,
}

const fiber = Effect.runFork(
	runWorker(deps, {
		relay: { pollMs: config.outboxPollMs, batch: 100, leaseMs: 30_000, redispatchAfterMs: 5 * 60_000 },
		routing: { concurrency: 4 },
		delivery: { concurrency: 16, leaseMs: config.delivery.leaseMs, maxAttempts: config.delivery.maxAttempts },
		recovery: { intervalMs: config.recoveryIntervalMs, stalledAfterMs: 10 * 60_000 },
	}).pipe(
		Effect.scoped,
		// All offers come from this process's relay (immediate wake-up), so a long poll keeps Redis/Upstash cost low.
		Effect.provide(
			queueLayer(Redacted.value(config.redisUrl!), {
				prefix: `${config.queuePrefix}:`,
				pollInterval: Duration.millis(config.queue.pollMs),
				lockRefreshInterval: Duration.millis(config.queue.lockRefreshMs),
				lockExpiration: Duration.millis(config.queue.lockExpirationMs),
			}),
		),
	),
)

// A crash between file creation and commit can strand ciphertext. Recheck all live references
// before deletion. Each database must have its own payload directory.
let sweeping = false
const sweep = setInterval(
	async () => {
		if (sweeping) return
		sweeping = true
		try {
			if (blobs) {
				await cleanupOrphanPayloadBlobs(sql, 24 * 60 * 60_000)
				return
			}
			// Skip known live files in memory so a sweep does not scan every table once per recording.
			const live = new Set(
				(
					await sql`select payload_ref as ref from events where payload_ref is not null
 union all select restricted_payload_ref from event_conflicts where restricted_payload_ref is not null
 union all select body_ref from deliveries where body_ref is not null`
				).map((row: { ref: string }) => row.ref),
			)
			await cleanupOrphanPayloads({
				directory: config.payloadDirectory,
				graceMs: 24 * 60 * 60_000,
				now: new Date(),
				isReferenced: async (ref) => {
					if (live.has(ref)) return true
					const [row] = await sql`select exists(select 1 from events where payload_ref=${ref})
 or exists(select 1 from event_conflicts where restricted_payload_ref=${ref})
 or exists(select 1 from deliveries where body_ref=${ref}) as retained`
					return row?.retained !== false
				},
			})
		} catch {
			log(JSON.stringify({ level: "warn", msg: "payload cleanup failed" }))
		} finally {
			sweeping = false
		}
	},
	6 * 60 * 60_000,
)
let stopping = false
fiber.addObserver(() => {
	if (!stopping) fail("worker exited unexpectedly")
})
const shutdown = async (signal: string) => {
	if (stopping) return
	stopping = true
	clearInterval(sweep)
	log(JSON.stringify({ level: "info", msg: "worker shutting down", signal }))
	const grace = setTimeout(() => fail("shutdown grace period exceeded; leases will be recovered on restart"), config.delivery.leaseMs)
	await Effect.runPromise(Fiber.interrupt(fiber))
	clearTimeout(grace)
	await sql.close()
	process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
