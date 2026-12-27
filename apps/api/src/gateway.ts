/**
 * Builds the API from validated configuration, without opening any listener. Shared by `main.ts` (local and
 * single-host: public + private management listeners) and the Vercel entry (`server.ts` at the repository root:
 * public listener only, management is never exposed there).
 *
 * Startup never runs migrations; readiness reports whether the schema is current. Missing required secrets stop
 * startup with a clear message (StartupError) instead of failing per request.
 */
import { RedisClient } from "bun"
import { constants } from "node:fs"
import { access, mkdir } from "node:fs/promises"
import { Cause, Effect, ManagedRuntime, Redacted } from "effect"
import { type GatewayConfigShape, loadConfig } from "@webhook-gateway/config"
import { makeProviderRegistry, makeTokenIssuer, SecretStore } from "@webhook-gateway/core"
import { checkSchemaReady, connectProject, makeDashboardQueries, makePostgresBlobBackend, openSql } from "@webhook-gateway/db"
import { makeElevenLabsAdapter } from "@webhook-gateway/provider-elevenlabs"
import { makeGitHubAdapter } from "@webhook-gateway/provider-github"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { envSecretStoreLayer, fileSecretStoreLayer, SECRET_REFS } from "@webhook-gateway/security"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { makeAppApi } from "./app-api.ts"
import { makeIngressHandler } from "./ingress.ts"
import { makeIngressLayer } from "./live.ts"
import { makeManagementApp } from "./management-app.ts"
import { makePublicApp } from "./public-app.ts"
import type { CheckStatus } from "./types.ts"

/** A startup problem whose message is safe to print (keys and refs only, never values). */
export class StartupError extends Error {}

const withTimeout = <A>(promise: Promise<A>, ms: number) =>
	Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))])

export const createGateway = async (env: Readonly<Record<string, string | undefined>>) => {
	const configExit = await Effect.runPromiseExit(loadConfig(env, "api"))
	if (configExit._tag === "Failure") {
		const error = Cause.squash(configExit.cause)
		throw new StartupError(error instanceof Error ? error.message : "invalid configuration")
	}
	const config: GatewayConfigShape = configExit.value

	const secretLayer = config.secretStore.kind === "file" ? fileSecretStoreLayer(config.secretStore.path) : envSecretStoreLayer(env)
	const resolveSecret = (ref: string) =>
		Effect.runPromise(
			Effect.gen(function* () {
				const store = yield* SecretStore
				return (yield* store.resolve(ref)).map((value) => Redacted.value(value))
			}).pipe(Effect.provide(secretLayer)),
		)

	const databaseUrl = Redacted.value(config.databaseUrl)
	const sql = openSql(databaseUrl, { max: config.databasePoolMax, idleTimeout: 30, connectionTimeout: 3, ca: config.databaseCaCert })
	const redis = config.redisUrl
		? new RedisClient(Redacted.value(config.redisUrl), { connectionTimeout: 2_000, autoReconnect: true })
		: undefined

	const probes = {
		database: async (): Promise<CheckStatus> => {
			const readiness = await withTimeout(Effect.runPromise(checkSchemaReady(sql)), 2_000).catch(() => undefined)
			return readiness?.ready ? "up" : "down"
		},
		payloadStore: async (): Promise<CheckStatus> => {
			// The postgres store lives in the database, which the database probe already covers.
			if (config.payloadStore === "postgres") return "up"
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
		throw new StartupError(`required secret is not configured: ${SECRET_REFS.correlationKey} (base64 of 32 bytes, see .env.example)`)
	const db = drizzle({ client: sql })
	const appApi = makeAppApi({ db, issuer: await Effect.runPromise(makeTokenIssuer(correlationKey)), resolveSecret })
	const ingressRuntime = ManagedRuntime.make(
		makeIngressLayer({
			databaseUrl,
			databaseCa: config.databaseCaCert,
			databasePoolMax: config.databasePoolMax,
			payloads: {
				directory: config.payloadDirectory,
				...(config.payloadStore === "postgres" ? { backend: makePostgresBlobBackend(sql) } : {}),
			},
			secretLayer,
			adapters,
		}),
	)
	const startupExit = await ingressRuntime.runPromiseExit(Effect.void)
	if (startupExit._tag === "Failure") {
		const error = Cause.squash(startupExit.cause)
		const tag = (error as { _tag?: string })._tag
		throw new StartupError(
			tag === "SecretUnavailable"
				? `required secret is not configured: ${(error as { secretRef?: string }).secretRef} (see .env.example)`
				: `ingress dependencies failed to start: ${error instanceof Error ? error.message : String(tag ?? "unknown")}`,
		)
	}

	const publicApp = makePublicApp({ registry, probes, ingress: makeIngressHandler({ runtime: ingressRuntime }), appApi })
	const makeManagement = () =>
		makeManagementApp({
			environment: config.environment,
			providers: registry.providers,
			publicBaseUrl: config.publicBaseUrl.href.replace(/\/+$/, ""),
			tokens: () => resolveSecret(SECRET_REFS.managementToken),
			probes,
			dashboard: makeDashboardQueries(db),
			operations: {
				connect: (input) => connectProject(db, input, { allowPorts: config.environment === "test" }),
				secretConfigured: async (ref) => (await resolveSecret(ref)).some((value) => value.trim().length > 0),
			},
		})

	return {
		config,
		registry,
		publicApp,
		makeManagement,
		/** Largest body any provider may send; the listener must accept at least this. */
		providerCeiling: Math.max(...adapters.map((adapter) => adapter.maxBodyBytes)),
		close: async () => {
			await ingressRuntime.dispose()
			redis?.close()
			await sql.close()
		},
	}
}
