/**
 * WG-003 acceptance: invalid config causes a clear startup failure without printing secrets; prod and dev
 * queue namespaces differ; the example contains no real secret.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Redacted } from "effect"
import { loadConfig, type Role } from "../src/index.ts"

const dev = {
	NODE_ENV: "development",
	PUBLIC_BASE_URL: "https://gateway-dev.example.test",
	DATABASE_URL: "postgresql://gateway:dev-pass-123@127.0.0.1:5432/gateway",
	REDIS_URL: "redis://127.0.0.1:6379",
	QUEUE_PREFIX: "webhook-gateway-dev",
}
const prod = {
	NODE_ENV: "production",
	PUBLIC_BASE_URL: "https://hooks.example.com",
	DATABASE_URL: "postgresql://gateway:S3cr3tPr0dPassw0rd@db.internal:5432/gateway?sslmode=verify-full",
	REDIS_URL: "rediss://default:UPSTASH_TOKEN_VALUE@x.upstash.io:6379",
	QUEUE_PREFIX: "webhook-gateway-prod",
}

const load = (env: Record<string, string | undefined>, role: Role = "worker") => Effect.runPromise(Effect.exit(loadConfig(env, role)))
const issuesOf = async (env: Record<string, string | undefined>, role: Role = "worker") => {
	const exit = await load(env, role)
	if (Exit.isSuccess(exit)) throw new Error("expected failure")
	return JSON.stringify(exit.cause)
}

describe("valid configuration", () => {
	test("development worker config loads with defaults and redacted URLs", async () => {
		const exit = await load(dev)
		if (!Exit.isSuccess(exit)) throw new Error(JSON.stringify(exit.cause))
		const config = exit.value
		expect(config).toMatchObject({
			environment: "development",
			queuePrefix: "webhook-gateway-dev",
			publicListener: { port: 3000 },
			managementListener: { port: 3001 },
		})
		expect(config.delivery).toEqual({ timeoutMs: 10_000, leaseMs: 60_000, maxAttempts: 6 })
		expect(config.queue).toEqual({ pollMs: 15_000, lockRefreshMs: 20_000, lockExpirationMs: 60_000 })
		expect(JSON.stringify(config)).not.toContain("dev-pass-123")
		expect(Redacted.value(config.databaseUrl)).toContain("dev-pass-123")
	})

	test("an api process starts without Redis; a worker does not", async () => {
		const { REDIS_URL: _, ...noRedis } = dev
		const api = await load(noRedis, "api")
		expect(Exit.isSuccess(api)).toBe(true)
		if (Exit.isSuccess(api)) expect(api.value.redisUrl).toBeUndefined()
		expect(await issuesOf(noRedis, "worker")).toContain("REDIS_URL")
	})
})

describe("invalid configuration", () => {
	test("fails clearly by key and never prints secret values", async () => {
		const message = await issuesOf({
			...prod,
			REDIS_URL: "redis://default:UPSTASH_TOKEN_VALUE@x.upstash.io:6379",
			DATABASE_URL: "mysql://root:S3cr3tPr0dPassw0rd@db/x",
		})
		expect(message).toContain("REDIS_URL")
		expect(message).toContain("DATABASE_URL")
		expect(message).not.toContain("UPSTASH_TOKEN_VALUE")
		expect(message).not.toContain("S3cr3tPr0dPassw0rd")
	})

	test("production and development queue namespaces can never be the same", async () => {
		expect(await issuesOf({ ...prod, QUEUE_PREFIX: "webhook-gateway-dev" })).toContain("QUEUE_PREFIX")
		expect(await issuesOf({ ...dev, QUEUE_PREFIX: "webhook-gateway-prod" })).toContain("QUEUE_PREFIX")
		expect(await issuesOf({ ...dev, QUEUE_PREFIX: "Bad Prefix!" })).toContain("QUEUE_PREFIX")
	})

	test("production requires https public URL and TLS Redis; dev file secrets are dev-only", async () => {
		expect(await issuesOf({ ...prod, PUBLIC_BASE_URL: "http://hooks.example.com" })).toContain("PUBLIC_BASE_URL")
		expect(await issuesOf({ ...prod, SECRET_STORE: "file", SECRETS_FILE: ".local/secrets.json" })).toContain("SECRET_STORE")
		expect(await issuesOf({ ...dev, SECRET_STORE: "file" })).toContain("SECRETS_FILE")
	})

	test("listener ports must be unique and management must stay on a local/private address", async () => {
		expect(await issuesOf({ ...dev, PUBLIC_PORT: "3000", MANAGEMENT_PORT: "3000" })).toContain("MANAGEMENT_PORT")
		expect(await issuesOf({ ...dev, MANAGEMENT_HOST: "0.0.0.0" })).toContain("MANAGEMENT_HOST")
		expect(await issuesOf({ ...dev, PUBLIC_PORT: "70000" })).toContain("PUBLIC_PORT")
	})

	test("production rejects development credentials and missing management secrets without printing them", async () => {
		expect(Exit.isSuccess(await load(prod))).toBe(true)
		expect(await issuesOf({ ...prod, DATABASE_URL: prod.DATABASE_URL.replace("verify-full", "disable") })).toContain("DATABASE_URL")
		expect(await issuesOf({ ...prod, DATABASE_URL: dev.DATABASE_URL })).toContain("DATABASE_URL")
		expect(await issuesOf({ ...prod, REDIS_URL: "rediss://default:replace-this@queue.internal:6379" })).toContain("REDIS_URL")
		expect(await issuesOf(prod, "api")).toContain("SECRET_MANAGEMENT_API_TOKEN")
		const message = await issuesOf({ ...prod, SECRET_RESEND_WEBHOOK: "replace-with-secret" })
		expect(message).toContain("SECRET_RESEND_WEBHOOK")
		expect(message).not.toContain("replace-with-secret")
	})
	test("ranges and relationships are enforced", async () => {
		expect(await issuesOf({ ...dev, DELIVERY_TIMEOUT_MS: "10000", DELIVERY_LEASE_MS: "15000" })).toContain("DELIVERY_LEASE_MS")
		expect(await issuesOf({ ...dev, MAX_DELIVERY_ATTEMPTS: "abc" })).toContain("MAX_DELIVERY_ATTEMPTS")
		expect(await issuesOf({ ...dev, QUEUE_LOCK_REFRESH_MS: "60000", QUEUE_LOCK_EXPIRATION_MS: "90000" })).toContain(
			"QUEUE_LOCK_EXPIRATION_MS",
		)
		expect(await issuesOf({ ...dev, QUEUE_POLL_MS: "500" })).toContain("QUEUE_POLL_MS")
		expect(await issuesOf({ ...dev, NODE_ENV: "prod" })).toContain("NODE_ENV")
		expect(await issuesOf({})).toContain("DATABASE_URL")
	})
})

describe("hosting without a shared disk (Vercel + Supabase)", () => {
	const pem = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUc2FtcGxl\n-----END CERTIFICATE-----"
	test("defaults: filesystem payloads, system trust, role-sized pools", async () => {
		const worker = await load(dev)
		const api = await load(dev, "api")
		if (!Exit.isSuccess(worker) || !Exit.isSuccess(api)) throw new Error("expected success")
		expect(worker.value).toMatchObject({ payloadStore: "filesystem", databaseCaCert: undefined, databasePoolMax: 20 })
		expect(api.value.databasePoolMax).toBe(10)
	})
	test("postgres payload store, a PEM CA (escaped newlines accepted) and a small pool", async () => {
		const exit = await load({ ...prod, PAYLOAD_STORE: "postgres", DATABASE_CA_CERT: pem.replaceAll("\n", "\\n"), DATABASE_POOL_MAX: "3" })
		if (!Exit.isSuccess(exit)) throw new Error(JSON.stringify(exit.cause))
		expect(exit.value).toMatchObject({ payloadStore: "postgres", databaseCaCert: pem, databasePoolMax: 3 })
	})
	test("invalid values are rejected by key", async () => {
		expect(await issuesOf({ ...dev, PAYLOAD_STORE: "s3" })).toContain("PAYLOAD_STORE")
		expect(await issuesOf({ ...dev, DATABASE_CA_CERT: "not a certificate" })).toContain("DATABASE_CA_CERT")
		expect(await issuesOf({ ...dev, DATABASE_POOL_MAX: "0" })).toContain("DATABASE_POOL_MAX")
	})
})

test(".env.example contains no real secret and passes validation shape", async () => {
	const text = await Bun.file(`${import.meta.dir}/../../../.env.example`).text()
	const env = Object.fromEntries(
		text
			.split("\n")
			.filter((line) => line.trim() && !line.trim().startsWith("#"))
			.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
	)
	expect(env.POSTGRES_PASSWORD).toBe("replace-with-url-safe-random-value")
	expect(text).not.toMatch(/whsec_[A-Za-z0-9+/]{20,}|rediss:\/\/default:[^<]/)
	expect(Exit.isSuccess(await load(env))).toBe(true)
})
