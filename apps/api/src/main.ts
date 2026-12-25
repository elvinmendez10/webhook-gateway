/**
 * API composition root (WG-006/013): `bun run --cwd apps/api start` or `bun run dev` at the root.
 * Starts the public ingress listener and the private management listener as separate servers.
 * Startup never runs migrations; readiness reports whether the schema is current. Missing required
 * secrets (payload encryption keys) stop startup with a clear message instead of failing per request.
 */
import { RedisClient, SQL } from "bun"
import { constants } from "node:fs"
import { access, mkdir } from "node:fs/promises"
import { Cause, Effect, ManagedRuntime, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import { makeProviderRegistry, makeTokenIssuer, SecretStore } from "@webhook-gateway/core"
import { checkSchemaReady, connectProject, makeDashboardQueries } from "@webhook-gateway/db"
import { makeElevenLabsAdapter } from "@webhook-gateway/provider-elevenlabs"
import { makeGitHubAdapter } from "@webhook-gateway/provider-github"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { envSecretStoreLayer, fileSecretStoreLayer, SECRET_REFS } from "@webhook-gateway/security"
import { makeManagementApp } from "./management-app.ts"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { makeAppApi } from "./app-api.ts"
import { makeIngressHandler } from "./ingress.ts"
import { makeIngressLayer } from "./live.ts"
import { makePublicApp } from "./public-app.ts"
import { sandboxOrigin } from "./sandbox.ts"
import { startListener, startListeners } from "./server.ts"
import type { CheckStatus } from "./types.ts"

const MANAGEMENT_TOKEN_REF = SECRET_REFS.managementToken

const fail = (message: string): never => {
	console.error(JSON.stringify({ level: "error", msg: message }))
	process.exit(1)
}

const configExit = await Effect.runPromiseExit(loadConfig(process.env, "api"))
if (configExit._tag === "Failure") {
	const error = Cause.squash(configExit.cause)
	fail(error instanceof Error ? error.message : "invalid configuration")
}
const config = configExit._tag === "Success" ? configExit.value : fail("invalid configuration")

const secretLayer = config.secretStore.kind === "file" ? fileSecretStoreLayer(config.secretStore.path) : envSecretStoreLayer(process.env)
const resolveSecret = (ref: string) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const store = yield* SecretStore
			return (yield* store.resolve(ref)).map((value) => Redacted.value(value))
		}).pipe(Effect.provide(secretLayer)),
	)

const sql = new SQL(Redacted.value(config.databaseUrl), { max: 10, idleTimeout: 30, connectionTimeout: 3 })
const redis = config.redisUrl
	? new RedisClient(Redacted.value(config.redisUrl), { connectionTimeout: 2_000, autoReconnect: true })
	: undefined

const withTimeout = <A>(promise: Promise<A>, ms: number) =>
	Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))])

const probes = {
	database: async (): Promise<CheckStatus> => {
		const readiness = await withTimeout(Effect.runPromise(checkSchemaReady(sql)), 2_000).catch(() => undefined)
		return readiness?.ready ? "up" : "down"
	},
	payloadStore: async (): Promise<CheckStatus> => {
		try {
			await mkdir(config.payloadDirectory, { recursive: true })
			await access(config.payloadDirectory, constants.W_OK)
			return "up"
		} catch {
			return "down"
		}
	},
	redis: async (): Promise<CheckStatus> => {
		if (!redis) return "down"
		return (await withTimeout(redis.send("PING", []), 1_000).catch(() => undefined)) === "PONG" ? "up" : "down"
	},
}

const adapters = [
	makeResendAdapter({ maxBodyBytes: config.limits.resendMaxBodyBytes }),
	makeElevenLabsAdapter({ maxBodyBytes: config.limits.elevenlabsMaxBodyBytes }),
	makeGitHubAdapter(),
]
const registry = makeProviderRegistry(adapters)
const correlationKey = Buffer.from((await resolveSecret(SECRET_REFS.correlationKey).catch(() => []))[0] ?? "", "base64")
if (correlationKey.byteLength < 32)
	fail(`required secret is not configured: ${SECRET_REFS.correlationKey} (base64 of 32 bytes, see .env.example)`)
const appApi = makeAppApi({ db: drizzle({ client: sql }), issuer: await Effect.runPromise(makeTokenIssuer(correlationKey)), resolveSecret })
const ingressRuntime = ManagedRuntime.make(
	makeIngressLayer({
		databaseUrl: Redacted.value(config.databaseUrl),
		payloads: { directory: config.payloadDirectory },
		secretLayer,
		adapters,
	}),
)
const startupExit = await ingressRuntime.runPromiseExit(Effect.void)
if (startupExit._tag === "Failure") {
	const error = Cause.squash(startupExit.cause)
	const tag = (error as { _tag?: string })._tag
	fail(
		tag === "SecretUnavailable"
			? `required secret is not configured: ${(error as { secretRef?: string }).secretRef} (see .env.example)`
			: `ingress dependencies failed to start: ${error instanceof Error ? error.message : String(tag ?? "unknown")}`,
	)
}
const providerCeiling = Math.max(...adapters.map((adapter) => adapter.maxBodyBytes))

const publicApp = makePublicApp({ registry, probes, ingress: makeIngressHandler({ runtime: ingressRuntime }), appApi })
const args = process.argv.slice(2)
if (args.length && args[0] !== "--sandbox-hooks") fail("Unexpected API arguments")
const sandbox = args.length
	? startListener({
			app: sandboxOrigin(publicApp, config.environment, args.slice(1)),
			hostname: "127.0.0.1",
			port: 3099,
			maxRequestBodySize: providerCeiling,
		})
	: undefined
const servers = startListeners({
	public: {
		app: publicApp,
		hostname: config.publicListener.host,
		port: config.publicListener.port,
		maxRequestBodySize: providerCeiling,
	},
	management: {
		app: makeManagementApp({
			environment: config.environment,
			providers: registry.providers,
			publicBaseUrl: config.publicBaseUrl.href.replace(/\/+$/, ""),
			tokens: () => resolveSecret(MANAGEMENT_TOKEN_REF),
			probes,
			dashboard: makeDashboardQueries(drizzle({ client: sql })),
			operations: {
				connect: (input) => connectProject(drizzle({ client: sql }), input, { allowPorts: config.environment === "test" }),
				secretConfigured: async (ref) => (await resolveSecret(ref)).some((value) => value.trim().length > 0),
			},
		}),
		hostname: config.managementListener.host,
		port: config.managementListener.port,
		maxRequestBodySize: 1024 * 1024,
	},
})

console.log(
	JSON.stringify({
		level: "info",
		msg: "listening",
		environment: config.environment,
		sandbox: sandbox?.port,
		public: `${config.publicListener.host}:${servers.publicServer.port}`,
		management: `${config.managementListener.host}:${servers.managementServer.port}`,
		providers: registry.providers,
	}),
)

let stopping = false
const shutdown = async (signal: string) => {
	if (stopping) return
	stopping = true
	console.log(JSON.stringify({ level: "info", msg: "shutting down", signal }))
	await Promise.all([servers.stop(), sandbox?.stop()])
	await ingressRuntime.dispose()
	redis?.close()
	await sql.close()
	process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
