/**
 * WG-007: migrations are applied by a dedicated command, serialized with a PostgreSQL advisory lock.
 * API processes only VERIFY schema readiness; they never run migrations (no concurrent auto-migrations).
 */
import { SQL } from "bun"
import { Effect } from "effect"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { migrate } from "drizzle-orm/bun-sql/postgres/migrator"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { DatabaseUnavailable } from "@webhook-gateway/contracts"

export const MIGRATIONS_FOLDER = new URL("../migrations", import.meta.url).pathname
export const MIGRATIONS_SCHEMA = "drizzle"
export const MIGRATIONS_TABLE = "__drizzle_migrations"
/** Arbitrary, fixed advisory-lock key for "webhook-gateway schema migrations". */
const MIGRATION_LOCK_KEY = 7_420_031_007

const migrationConfig = { migrationsFolder: MIGRATIONS_FOLDER, migrationsSchema: MIGRATIONS_SCHEMA, migrationsTable: MIGRATIONS_TABLE }

export interface MigrationResult {
	readonly applied: number
	readonly total: number
}

/** Applies pending migrations under an exclusive advisory lock. Safe to run from several processes at once. */
export const runMigrations = (databaseUrl: string): Effect.Effect<MigrationResult, DatabaseUnavailable> =>
	Effect.acquireUseRelease(
		Effect.sync(() => new SQL(databaseUrl, { max: 1 })),
		(client) =>
			Effect.tryPromise({
				try: async () => {
					// One connection: the session-level lock and the migration run share it.
					await client`select pg_advisory_lock(${MIGRATION_LOCK_KEY})`
					try {
						const before = await appliedHashes(client)
						await migrate(drizzle({ client }), migrationConfig)
						const after = await appliedHashes(client)
						return { applied: after.size - before.size, total: readMigrationFiles(migrationConfig).length }
					} finally {
						await client`select pg_advisory_unlock(${MIGRATION_LOCK_KEY})`
					}
				},
				catch: () => new DatabaseUnavailable({ operation: "migrate" }),
			}),
		(client) => Effect.promise(() => client.close()),
	)

const appliedHashes = async (client: SQL): Promise<Set<string>> => {
	const [exists] = await client`select to_regclass(${`${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`}) is not null as present`
	if (!exists?.present) return new Set()
	const rows: Array<{ hash: string }> = await client.unsafe(`select hash from "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}"`)
	return new Set(rows.map((row) => row.hash))
}

export type SchemaReadiness = { readonly ready: true } | { readonly ready: false; readonly missing: number }

/** Readiness probe for API/worker startup: every local migration must already be applied. */
export const checkSchemaReady = (client: SQL): Effect.Effect<SchemaReadiness, DatabaseUnavailable> =>
	Effect.tryPromise({
		try: async (): Promise<SchemaReadiness> => {
			const applied = await appliedHashes(client)
			const missing = readMigrationFiles(migrationConfig).filter((m) => !applied.has(m.hash)).length
			return missing === 0 ? { ready: true } : { ready: false, missing }
		},
		catch: () => new DatabaseUnavailable({ operation: "schema_readiness" }),
	})
