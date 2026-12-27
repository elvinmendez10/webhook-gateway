/** Scoped PostgreSQL access shared by the repositories: one Bun SQL pool, closed on shutdown. */
import { SQL } from "bun"
import { Context, Effect, Layer } from "effect"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { DatabaseUnavailable } from "@webhook-gateway/contracts"

const makeDb = (client: SQL) => drizzle({ client })
export type Db = ReturnType<typeof makeDb>
/** A Drizzle handle or an open transaction on it. */
export type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0]

export class Database extends Context.Service<Database, { readonly db: Db; readonly sql: SQL }>()("@webhook-gateway/db/Database") {}

export interface SqlOptions {
	readonly max?: number | undefined
	readonly idleTimeout?: number
	readonly connectionTimeout?: number
	/** PEM of a private CA that signs the server certificate (e.g. Supabase). Verification stays verify-full. */
	readonly ca?: string | undefined
}

/** Opens a Bun SQL pool. A `ca` adds trust for that certificate authority only for this pool. */
export const openSql = (url: string, { ca, ...options }: SqlOptions = {}) =>
	new SQL(url, { ...options, ...(ca ? { tls: { ca, rejectUnauthorized: true } } : {}) })

export const databaseLayer = (url: string, options: { readonly max?: number | undefined; readonly ca?: string | undefined } = {}) =>
	Layer.effect(
		Database,
		Effect.acquireRelease(
			Effect.sync(() => {
				const sql = openSql(url, { max: options.max ?? 10, idleTimeout: 30, connectionTimeout: 3, ca: options.ca })
				return { sql, db: makeDb(sql) }
			}),
			({ sql }) => Effect.promise(() => sql.close()),
		),
	)

/** Runs a query; any driver error becomes DatabaseUnavailable (no SQL, parameters or values leak). */
export const query = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, DatabaseUnavailable> =>
	Effect.tryPromise({ try: run, catch: () => new DatabaseUnavailable({ operation }) })

export const POSTGRES_UNIQUE_VIOLATION = "23505"
export const isUniqueViolation = (error: unknown) => {
	const e = error as { errno?: unknown; code?: unknown; cause?: { errno?: unknown; code?: unknown } }
	return [e?.errno, e?.code, e?.cause?.errno, e?.cause?.code].includes(POSTGRES_UNIQUE_VIOLATION)
}
