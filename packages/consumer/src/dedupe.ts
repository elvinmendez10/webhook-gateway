/**
 * Consumer-owned transactional deduplication.
 *
 * The gateway delivers at least once: a lost acknowledgement (timeout, crash after your commit) makes it send
 * the same delivery again. Record the dedupe key in YOUR database, under a UNIQUE constraint, in the SAME
 * transaction as the business state change. Then a repeat either finds the key (duplicate: answer 2xx, do
 * nothing) or, if the first attempt rolled back, processes normally. A concurrent duplicate blocks on the
 * unique index until the first transaction finishes, then sees it.
 *
 * External side effects (emails, payments, third-party APIs) cannot join a database transaction: write an
 * outbox row in the transaction and perform the call afterwards with the provider's idempotency key.
 */

export type RunOnceResult<T> = { readonly duplicate: true } | { readonly duplicate: false; readonly result: T }

/** Runs `work` at most once per key, atomically with the key's receipt. `Tx` is your transaction handle. */
export interface DedupeStore<Tx> {
	readonly runOnce: <T>(key: string, work: (tx: Tx) => Promise<T>) => Promise<RunOnceResult<T>>
}

/** Minimal shape of a Bun SQL (or postgres.js-style) client: `begin` opens a transaction. */
export interface SqlClient<Tx extends SqlTransaction = SqlTransaction> {
	readonly begin: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>
}
export interface SqlTransaction {
	readonly unsafe: (query: string, params?: ReadonlyArray<unknown>) => PromiseLike<ReadonlyArray<unknown>>
}

const TABLE = /^[a-z_][a-z0-9_]{0,62}$/

/** DDL for the receipts table used by `sqlDedupe` (PostgreSQL). Run it in your own migrations. */
export const receiptsTableSql = (table = "webhook_receipts") => {
	if (!TABLE.test(table)) throw new Error("invalid table name")
	return `create table if not exists "${table}" (
	dedupe_key text primary key,
	received_at timestamptz not null default now()
)`
}

/**
 * PostgreSQL receipts with Bun SQL (`new SQL(url)`), or any client exposing `begin` and `unsafe`.
 * Receipts must outlive the gateway's redelivery window (24h retries, plus operator replays, which reuse the
 * delivery id): prune them after a generous period such as 30 days.
 */
export const sqlDedupe = <Tx extends SqlTransaction>(sql: SqlClient<Tx>, options: { readonly table?: string } = {}): DedupeStore<Tx> => {
	const table = options.table ?? "webhook_receipts"
	if (!TABLE.test(table)) throw new Error("invalid table name")
	const insert = `insert into "${table}" (dedupe_key) values ($1) on conflict (dedupe_key) do nothing returning dedupe_key`
	return {
		runOnce: (key, work) =>
			sql.begin(async (tx) => {
				const inserted = await tx.unsafe(insert, [key])
				if (inserted.length === 0) return { duplicate: true } as const
				return { duplicate: false, result: await work(tx) } as const
			}),
	}
}

/**
 * In-memory store for tests and local development only: not durable and not shared between processes.
 * Keys are released when `work` fails, like a rolled-back transaction.
 */
export const memoryDedupe = (): DedupeStore<undefined> & { readonly keys: ReadonlySet<string> } => {
	const done = new Set<string>()
	const running = new Map<string, Promise<unknown>>()
	const runOnce = async <T>(key: string, work: (tx: undefined) => Promise<T>): Promise<RunOnceResult<T>> => {
		// Serialize concurrent duplicates, like a unique index would: wait for the attempt in progress, then
		// re-check (it may have failed and released the key, and another waiter may have started first).
		// oxlint-disable-next-line no-await-in-loop -- sequential by design: each wait depends on the last
		while (running.has(key)) await running.get(key)!.catch(() => undefined)
		if (done.has(key)) return { duplicate: true }
		const attempt = work(undefined)
		running.set(key, attempt)
		try {
			const result = await attempt
			done.add(key)
			return { duplicate: false, result }
		} finally {
			running.delete(key)
		}
	}
	return { runOnce, keys: done }
}
