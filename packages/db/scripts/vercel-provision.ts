/**
 * Prepares a Supabase database for the Vercel deployment (idempotent, safe to re-run):
 *   1. creates or updates the login roles gateway_api, gateway_worker and gateway_dashboard (random passwords, kept);
 *   2. applies migrations as the database owner;
 *   3. applies infra/runtime-grants.sql and infra/dashboard-grants.sql (least privilege per process);
 *   4. removes every privilege of Supabase's public Data API roles (anon, authenticated) on the gateway tables,
 *      now and for future tables, so nothing is readable through the REST API even if the Data API is enabled;
 *   5. writes the runtime connection URLs and generated gateway secrets to a 0600 state file.
 *
 * Usage (values come from files or the environment, never from arguments, and are never printed):
 *   NODE_EXTRA_CA_CERTS=infra/vercel/supabase-ca.crt \
 *   SUPABASE_OWNER_URL_FILE=.local/supabase-owner-url \
 *   bun packages/db/scripts/vercel-provision.ts [.local/vercel-production.env]
 */
import { SQL } from "bun"
import { chmod } from "node:fs/promises"
import { Effect } from "effect"
import { runMigrations } from "../src/migrations.ts"

const fail = (message: string): never => {
	console.error(`provision failed: ${message}`)
	process.exit(1)
}

const statePath = process.argv[2] ?? ".local/vercel-production.env"
const ownerFile = process.env.SUPABASE_OWNER_URL_FILE ?? fail("set SUPABASE_OWNER_URL_FILE to a file holding the owner URL")
const ownerUrl = new URL((await Bun.file(ownerFile).text()).trim())
if (ownerUrl.searchParams.get("sslmode") !== "verify-full") ownerUrl.searchParams.set("sslmode", "verify-full")
if (!process.env.NODE_EXTRA_CA_CERTS) fail("set NODE_EXTRA_CA_CERTS to the Supabase CA certificate")

// Supabase's pooler addresses a role as "<role>.<project-ref>".
const [, projectRef] = decodeURIComponent(ownerUrl.username).split(".")
if (!projectRef) fail("the owner URL must use the session pooler user postgres.<project-ref>")

const readState = async () => {
	const file = Bun.file(statePath)
	if (!(await file.exists())) return new Map<string, string>()
	return new Map(
		(await file.text())
			.split("\n")
			.filter((line) => line.includes("=") && !line.startsWith("#"))
			.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
	)
}
const state = await readState()
const hex = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex")
const base64 = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64")
const keep = (key: string, make: () => string) => {
	const value = state.get(key) ?? make()
	state.set(key, value)
	return value
}
const apiPassword = keep("GATEWAY_API_PASSWORD", () => hex(24))
const workerPassword = keep("GATEWAY_WORKER_PASSWORD", () => hex(24))
const dashboardPassword = keep("GATEWAY_DASHBOARD_PASSWORD", () => hex(24))
keep("SECRET_PAYLOADS_ENCRYPTION_KEYS", () => `p1:${base64(32)}`)
keep("SECRET_GATEWAY_CORRELATION_KEY", () => base64(32))
keep("SECRET_MANAGEMENT_API_TOKEN", () => hex(32))
// The hosted dashboard calls its in-process management API with its own token.
keep("DASHBOARD_MANAGEMENT_API_TOKEN", () => hex(32))

const runtimeUrl = (role: string, password: string) => {
	const url = new URL(ownerUrl)
	url.username = encodeURIComponent(`${role}.${projectRef}`)
	url.password = password
	url.search = "?sslmode=verify-full"
	return url.toString()
}
state.set("API_DATABASE_URL", runtimeUrl("gateway_api", apiPassword))
state.set("WORKER_DATABASE_URL", runtimeUrl("gateway_worker", workerPassword))
state.set("DASHBOARD_DATABASE_URL", runtimeUrl("gateway_dashboard", dashboardPassword))

const owner = new SQL(ownerUrl.toString(), { max: 1, connectionTimeout: 10 })
let step = "roles"
try {
	for (const [role, password] of [
		["gateway_api", apiPassword],
		["gateway_worker", workerPassword],
		["gateway_dashboard", dashboardPassword],
	] as const) {
		step = `role ${role}`
		const [exists] = await owner`select 1 from pg_roles where rolname = ${role}`
		// Role names are constants; passwords are hex, so they are safe as literals in DDL (DDL takes no parameters).
		// PostgreSQL 17 lets a non-superuser owner set role attributes only when creating the role; on re-runs only the
		// password and LOGIN change. New roles never get SUPERUSER, CREATEDB or CREATEROLE.
		await owner.unsafe(
			exists
				? `alter role ${role} with login password '${password}'`
				: `create role ${role} with login password '${password}' nosuperuser nocreatedb nocreaterole`,
		)
	}
	console.log("roles: gateway_api, gateway_worker, gateway_dashboard ready")

	step = "migrations"
	const migrated = await Effect.runPromise(runMigrations(ownerUrl.toString()))
	console.log(`migrations: ${migrated.applied} applied, ${migrated.total} total`)

	step = "runtime grants"
	await owner.unsafe(await Bun.file(new URL("../../../infra/runtime-grants.sql", import.meta.url)).text())
	step = "dashboard grants"
	await owner.unsafe(await Bun.file(new URL("../../../infra/dashboard-grants.sql", import.meta.url)).text())
	console.log("runtime and dashboard grants applied")

	step = "Data API lockdown"
	await owner.unsafe(`
		revoke all on all tables in schema public from anon, authenticated;
		revoke all on all sequences in schema public from anon, authenticated;
		revoke all on all functions in schema public from anon, authenticated;
		alter default privileges in schema public revoke all on tables from anon, authenticated;
		alter default privileges in schema public revoke all on sequences from anon, authenticated;
		alter default privileges in schema public revoke all on functions from anon, authenticated;
	`)
	const [exposed] = await owner`select count(*)::int as n from information_schema.role_table_grants
		where table_schema = 'public' and grantee in ('anon', 'authenticated')`
	if (exposed?.n !== 0) fail(`${exposed?.n} public Data API grants remain`)
	console.log("Supabase Data API roles have no access to gateway tables")
} catch (error) {
	// Driver errors can echo statements; print only the error class and code.
	const e = error as { name?: string; code?: string; errno?: string }
	fail(`${step}: ${e?.name ?? "error"} ${e?.errno ?? e?.code ?? ""}`.trim())
} finally {
	await owner.close()
}

await Bun.write(
	statePath,
	`# Generated by packages/db/scripts/vercel-provision.ts. Secrets: keep this file private (0600), never commit it.\n${[...state]
		.map(([key, value]) => `${key}=${value}`)
		.join("\n")}\n`,
)
await chmod(statePath, 0o600)
console.log(`state written to ${statePath} (0600)`)
