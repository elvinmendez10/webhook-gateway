/**
 * WG-003 (AIR-1836): typed, validated runtime configuration.
 *
 * - Validation happens once at startup and reports every problem by KEY; values are never printed.
 * - Secrets-in-URLs (DATABASE_URL, REDIS_URL) are held as Redacted.
 * - An "api" process does not need Redis to start: durable ingress only depends on PostgreSQL.
 * - Queue namespaces are bound to the environment, so production and development can never share one.
 *
 * Bun auto-loads `.env`; Compose reads the same file via `--env-file .env`. Pass the env explicitly.
 */
import { Context, Data, Effect, Layer, Redacted } from "effect"

export type Role = "api" | "worker" | "migrate"
export type RuntimeEnvironment = "development" | "test" | "staging" | "production"

export interface GatewayConfigShape {
	readonly environment: RuntimeEnvironment
	readonly role: Role
	readonly publicListener: { readonly host: string; readonly port: number }
	readonly managementListener: { readonly host: string; readonly port: number }
	readonly publicBaseUrl: URL
	readonly databaseUrl: Redacted.Redacted<string>
	/** Absent only for roles that do not need the queue (api, migrate). */
	readonly redisUrl: Redacted.Redacted<string> | undefined
	readonly queuePrefix: string
	/** PEM of a private CA for DATABASE_URL (e.g. Supabase). Absent: the system trust store. */
	readonly databaseCaCert: string | undefined
	/** Connections per pool. Keep it small behind a pooler with a fixed budget (e.g. Supabase Free). */
	readonly databasePoolMax: number
	/** "filesystem": large payloads on local disk. "postgres": in payload_blobs (no shared disk, e.g. Vercel). */
	readonly payloadStore: "filesystem" | "postgres"
	readonly payloadDirectory: string
	readonly secretStore: { readonly kind: "env" } | { readonly kind: "file"; readonly path: string }
	readonly limits: { readonly resendMaxBodyBytes: number; readonly elevenlabsMaxBodyBytes: number }
	readonly delivery: { readonly timeoutMs: number; readonly leaseMs: number; readonly maxAttempts: number }
	readonly outboxPollMs: number
	readonly recoveryIntervalMs: number
	/** Idle Redis polling. Offers wake the worker immediately, so these only bound idle cost and crash recovery. */
	readonly queue: { readonly pollMs: number; readonly lockRefreshMs: number; readonly lockExpirationMs: number }
}

export class GatewayConfig extends Context.Service<GatewayConfig, GatewayConfigShape>()("@webhook-gateway/config/GatewayConfig") {}

export interface ConfigIssue {
	readonly key: string
	readonly problem: string
}

export class ConfigValidationError extends Data.TaggedError("ConfigValidationError")<{ readonly issues: ReadonlyArray<ConfigIssue> }> {
	override get message() {
		return `Invalid configuration:\n${this.issues.map((i) => `  - ${i.key}: ${i.problem}`).join("\n")}`
	}
}

const QUEUE_SUFFIX: Record<RuntimeEnvironment, string> = { development: "-dev", test: "-test", staging: "-staging", production: "-prod" }

const isLoopbackOrPrivate = (host: string) =>
	host === "localhost" ||
	host.startsWith("127.") ||
	host === "::1" ||
	host.startsWith("10.") ||
	host.startsWith("192.168.") ||
	/^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
	/^f[cd][0-9a-f]{2}:/i.test(host)

const validate = (
	env: Readonly<Record<string, string | undefined>>,
	role: Role,
): Effect.Effect<GatewayConfigShape, ConfigValidationError> => {
	const issues: ConfigIssue[] = []
	const problem = (key: string, text: string) => issues.push({ key, problem: text })
	const read = (key: string) => {
		const value = env[key]?.trim()
		return value === undefined || value === "" ? undefined : value
	}
	const required = (key: string) => {
		const value = read(key)
		if (value === undefined) problem(key, "is required")
		return value
	}
	const int = (key: string, fallback: number | undefined, min: number, max: number) => {
		const raw = read(key)
		if (raw === undefined) {
			if (fallback === undefined) problem(key, "is required")
			return fallback ?? min
		}
		const value = Number(raw)
		if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
			problem(key, "must be a whole number")
			return min
		}
		if (value < min || value > max) problem(key, `must be between ${min} and ${max}`)
		return value
	}
	const url = (key: string, schemes: ReadonlyArray<string>) => {
		const raw = required(key)
		if (raw === undefined) return undefined
		try {
			const parsed = new URL(raw)
			if (!schemes.includes(parsed.protocol)) problem(key, `must use ${schemes.map((s) => s.replace(":", "://")).join(" or ")}`)
			return parsed
		} catch {
			problem(key, "is not a valid URL")
			return undefined
		}
	}

	const environmentRaw = read("NODE_ENV") ?? "development"
	const environment = (["development", "test", "staging", "production"] as const).find((e) => e === environmentRaw)
	if (!environment) problem("NODE_ENV", "must be development, test, staging or production")
	const runtimeEnv = environment ?? "development"
	const deployed = runtimeEnv === "staging" || runtimeEnv === "production"

	const publicHost = read("PUBLIC_HOST") ?? "127.0.0.1"
	const publicPort = int("PUBLIC_PORT", 3000, 1, 65535)
	const managementHost = read("MANAGEMENT_HOST") ?? "127.0.0.1"
	const managementPort = int("MANAGEMENT_PORT", 3001, 1, 65535)
	if (publicPort === managementPort) problem("MANAGEMENT_PORT", "must differ from PUBLIC_PORT (separate listeners)")
	if (!isLoopbackOrPrivate(managementHost)) problem("MANAGEMENT_HOST", "must be a loopback or private-network address")

	const publicBaseUrl = url("PUBLIC_BASE_URL", deployed ? ["https:"] : ["https:", "http:"])
	if (publicBaseUrl && (publicBaseUrl.username || publicBaseUrl.password)) problem("PUBLIC_BASE_URL", "must not contain credentials")

	const database = url("DATABASE_URL", ["postgres:", "postgresql:"])
	if (database && !database.pathname.replace("/", "")) problem("DATABASE_URL", "must name a database")

	const needsRedis = role === "worker"
	let redis: URL | undefined
	if (needsRedis || read("REDIS_URL") !== undefined) {
		redis = url("REDIS_URL", runtimeEnv === "production" ? ["rediss:"] : ["redis:", "rediss:"])
	}

	if (runtimeEnv === "production") {
		if (
			database &&
			(database.searchParams.getAll("sslmode").join(",") !== "verify-full" ||
				database.searchParams.has("ssl") ||
				database.searchParams.has("tls"))
		)
			problem("DATABASE_URL", "production requires sslmode=verify-full without conflicting TLS options")
		const placeholder = /^(?:replace[-_]|change[-_]?me|dev[-_]|test[-_]|ci-only|password$|<)/i
		for (const [key, connection] of [
			["DATABASE_URL", database],
			["REDIS_URL", redis],
		] as const) {
			if (!connection) continue
			if (
				["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(connection.hostname) ||
				!connection.password ||
				placeholder.test(connection.password)
			)
				problem(key, "production requires a dedicated remote service with non-example credentials")
		}
		for (const key of Object.keys(env).filter((k) => k.startsWith("SECRET_") && k !== "SECRET_STORE")) {
			if (placeholder.test(read(key) ?? "")) problem(key, "replace example credentials before deployment")
		}
		if (role === "api" && (read("SECRET_MANAGEMENT_API_TOKEN") ?? "").split(/\s+/).some((value) => value.length < 32))
			problem("SECRET_MANAGEMENT_API_TOKEN", "production requires management tokens of at least 32 characters")
	}
	const queuePrefix = required("QUEUE_PREFIX") ?? ""
	if (queuePrefix && !/^[a-z0-9][a-z0-9:-]{2,62}$/.test(queuePrefix)) problem("QUEUE_PREFIX", "must be 3-63 chars of a-z, 0-9, '-' or ':'")
	else if (queuePrefix && !queuePrefix.endsWith(QUEUE_SUFFIX[runtimeEnv]))
		problem("QUEUE_PREFIX", `must end with "${QUEUE_SUFFIX[runtimeEnv]}" for NODE_ENV=${runtimeEnv}`)

	const payloadDirectory = read("PAYLOAD_DIRECTORY") ?? ".local/payloads"
	const payloadStore = read("PAYLOAD_STORE") ?? "filesystem"
	if (payloadStore !== "filesystem" && payloadStore !== "postgres") problem("PAYLOAD_STORE", "must be filesystem or postgres")
	// Hosting dashboards often store multi-line values with literal "\n"; accept both forms.
	const databaseCaCert = read("DATABASE_CA_CERT")?.replaceAll("\\n", "\n")
	if (databaseCaCert !== undefined && !/^-----BEGIN CERTIFICATE-----\n[\s\S]+-----END CERTIFICATE-----$/.test(databaseCaCert))
		problem("DATABASE_CA_CERT", "must be a PEM certificate")

	const secretStoreKind = read("SECRET_STORE") ?? "env"
	let secretStore: GatewayConfigShape["secretStore"] = { kind: "env" }
	if (secretStoreKind === "file") {
		if (deployed) problem("SECRET_STORE", "file secret store is for development only")
		const path = required("SECRETS_FILE")
		secretStore = { kind: "file", path: path ?? "" }
	} else if (secretStoreKind !== "env") problem("SECRET_STORE", "must be env or file")

	const timeoutMs = int("DELIVERY_TIMEOUT_MS", 10_000, 1_000, 30_000)
	const leaseMs = int("DELIVERY_LEASE_MS", 60_000, 5_000, 600_000)
	if (leaseMs < timeoutMs * 2) problem("DELIVERY_LEASE_MS", "must be at least twice DELIVERY_TIMEOUT_MS")
	const queuePollMs = int("QUEUE_POLL_MS", 15_000, 1_000, 600_000)
	const lockRefreshMs = int("QUEUE_LOCK_REFRESH_MS", 20_000, 1_000, 600_000)
	const lockExpirationMs = int("QUEUE_LOCK_EXPIRATION_MS", 60_000, 5_000, 1_800_000)
	if (lockExpirationMs < lockRefreshMs * 2) problem("QUEUE_LOCK_EXPIRATION_MS", "must be at least twice QUEUE_LOCK_REFRESH_MS")

	const config: GatewayConfigShape = {
		environment: runtimeEnv,
		role,
		publicListener: { host: publicHost, port: publicPort },
		managementListener: { host: managementHost, port: managementPort },
		publicBaseUrl: publicBaseUrl ?? new URL("http://invalid.local"),
		databaseUrl: Redacted.make(database?.toString() ?? ""),
		redisUrl: redis ? Redacted.make(redis.toString()) : undefined,
		queuePrefix,
		databaseCaCert,
		databasePoolMax: int("DATABASE_POOL_MAX", role === "worker" ? 20 : 10, 1, 100),
		payloadStore: payloadStore === "postgres" ? "postgres" : "filesystem",
		payloadDirectory,
		secretStore,
		limits: {
			resendMaxBodyBytes: int("RESEND_MAX_BODY_BYTES", 2_097_152, 1_024, 10_485_760),
			elevenlabsMaxBodyBytes: int("ELEVENLABS_MAX_BODY_BYTES", 67_108_864, 1_024, 134_217_728),
		},
		delivery: { timeoutMs, leaseMs, maxAttempts: int("MAX_DELIVERY_ATTEMPTS", 6, 1, 20) },
		outboxPollMs: int("OUTBOX_POLL_MS", 1_000, 100, 60_000),
		recoveryIntervalMs: int("RECOVERY_INTERVAL_MS", 60_000, 1_000, 3_600_000),
		queue: { pollMs: queuePollMs, lockRefreshMs, lockExpirationMs },
	}
	return issues.length > 0 ? Effect.fail(new ConfigValidationError({ issues })) : Effect.succeed(config)
}

export const loadConfig = (
	env: Readonly<Record<string, string | undefined>>,
	role: Role,
): Effect.Effect<GatewayConfigShape, ConfigValidationError> => Effect.suspend(() => validate(env, role))

export const gatewayConfigLayer = (role: Role, env: Readonly<Record<string, string | undefined>> = process.env) =>
	Layer.effect(GatewayConfig, loadConfig(env, role))
