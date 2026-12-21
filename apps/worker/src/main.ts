/**
 * Worker composition root (WG-024): `bun run --cwd apps/worker start` (or via `bun run dev`).
 * Relay, routing, delivery and recovery loops against PostgreSQL (authoritative) and Redis (queue).
 * SIGTERM/SIGINT: stop taking work, let in-flight handlers commit (bounded by the HTTP timeout), then exit.
 */
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Cause, Duration, Effect, Fiber, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import { makeProviderRegistry, makeTokenIssuer, SecretStore } from "@webhook-gateway/core"
import { importPayloadKeys, makePayloadStore } from "@webhook-gateway/db"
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

const sql = new SQL(Redacted.value(config.databaseUrl), { max: 20, idleTimeout: 30 })
const deps = {
	db: drizzle({ client: sql }),
	payloads: makePayloadStore({ keys: payloadKeys, directory: config.payloadDirectory }),
	registry: makeProviderRegistry([makeResendAdapter({ maxBodyBytes: config.limits.resendMaxBodyBytes })]),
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
				pollInterval: Duration.seconds(15),
				lockRefreshInterval: Duration.seconds(20),
				lockExpiration: Duration.seconds(60),
			}),
		),
	),
)

let stopping = false
const shutdown = async (signal: string) => {
	if (stopping) return
	stopping = true
	log(JSON.stringify({ level: "info", msg: "worker shutting down", signal }))
	const grace = setTimeout(() => fail("shutdown grace period exceeded; leases will be recovered on restart"), config.delivery.leaseMs)
	await Effect.runPromise(Fiber.interrupt(fiber))
	clearTimeout(grace)
	await sql.close()
	process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
