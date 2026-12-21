/**
 * API composition root (WG-006): `bun run --cwd apps/api start` or `bun run dev` at the root.
 * Starts the public ingress listener and the private management listener as separate servers.
 * Startup never runs migrations; readiness reports whether the schema is current.
 */
import { RedisClient, SQL } from "bun"
import { constants } from "node:fs"
import { access, mkdir } from "node:fs/promises"
import { Cause, Effect, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import { makeProviderRegistry, SecretStore } from "@webhook-gateway/core"
import { checkSchemaReady } from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { envSecretStoreLayer, fileSecretStoreLayer } from "@webhook-gateway/security"
import { makeManagementApp } from "./management-app.ts"
import { ingressNotEnabled, makePublicApp } from "./public-app.ts"
import { startListeners } from "./server.ts"
import type { CheckStatus } from "./types.ts"

const MANAGEMENT_TOKEN_REF = "management/api-token"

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

const sql = new SQL(Redacted.value(config.databaseUrl), { max: 10, idleTimeout: 30 })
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

const registry = makeProviderRegistry([makeResendAdapter({ maxBodyBytes: config.limits.resendMaxBodyBytes })])
const providerCeiling = Math.max(config.limits.resendMaxBodyBytes, 1024)

const servers = startListeners({
	public: {
		app: makePublicApp({ registry, probes, ingress: ingressNotEnabled }),
		hostname: config.publicListener.host,
		port: config.publicListener.port,
		maxRequestBodySize: providerCeiling,
	},
	management: {
		app: makeManagementApp({
			environment: config.environment,
			providers: registry.providers,
			tokens: () => resolveSecret(MANAGEMENT_TOKEN_REF),
			probes,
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
	await servers.stop()
	redis?.close()
	await sql.close()
	process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
