/**
 * WG-021 (AIR-1847): durable outbox relay (PostgreSQL side).
 *
 * PostgreSQL is authoritative; Redis only carries {workId, dispatchVersion}.
 * - Claim: eligible open rows (available, not leased by another relay, due for (re)dispatch) are locked with
 *   FOR UPDATE SKIP LOCKED, given a relay token + short lease, and committed BEFORE publishing.
 * - A row that was already published once gets a NEW dispatch version when re-offered, so a lost or
 *   terminal Redis entry (whose id stays reserved in the queue store) can never block recovery.
 * - After publishing: next_dispatch_at moves forward (token-guarded). If publishing fails the lease is released.
 * - A work row is completed only by the processing transaction, never by Redis acknowledgement.
 */
import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm"
import type { Effect } from "effect"
import type { DatabaseUnavailable } from "@webhook-gateway/contracts"
import { type Db, type DbOrTx, query } from "./client.ts"
import * as t from "./schema.ts"

export type OutboxKind = (typeof t.OUTBOX_KINDS)[number]

export interface DispatchItem {
	readonly workId: string
	readonly kind: OutboxKind
	readonly dispatchVersion: number
}

export const claimOutboxForRelay = (
	db: Db,
	options: { readonly now: Date; readonly limit: number; readonly leaseMs: number },
): Effect.Effect<{ readonly relayToken: string; readonly items: ReadonlyArray<DispatchItem> }, DatabaseUnavailable> =>
	query("relay_claim", () =>
		db.transaction(async (tx) => {
			const rows = await tx
				.select({
					id: t.outbox.id,
					kind: t.outbox.kind,
					dispatchVersion: t.outbox.dispatchVersion,
					nextDispatchAt: t.outbox.nextDispatchAt,
				})
				.from(t.outbox)
				.where(
					and(
						isNull(t.outbox.completedAt),
						lte(t.outbox.availableAt, options.now),
						or(isNull(t.outbox.nextDispatchAt), lte(t.outbox.nextDispatchAt, options.now)),
						or(isNull(t.outbox.relayLeaseUntil), lt(t.outbox.relayLeaseUntil, options.now)),
					),
				)
				.orderBy(asc(t.outbox.availableAt))
				.limit(options.limit)
				.for("update", { skipLocked: true })
			const relayToken = crypto.randomUUID()
			const leaseUntil = new Date(options.now.getTime() + options.leaseMs)
			const items: DispatchItem[] = []
			for (const row of rows) {
				const dispatchVersion = row.nextDispatchAt === null ? row.dispatchVersion : row.dispatchVersion + 1
				// oxlint-disable-next-line no-await-in-loop -- one transaction, rows already locked
				await tx.update(t.outbox).set({ dispatchVersion, relayToken, relayLeaseUntil: leaseUntil }).where(eq(t.outbox.id, row.id))
				items.push({ workId: row.id, kind: row.kind as OutboxKind, dispatchVersion })
			}
			return { relayToken, items }
		}),
	)

export const markPublished = (
	db: DbOrTx,
	input: { readonly workIds: ReadonlyArray<string>; readonly relayToken: string; readonly now: Date; readonly redispatchAfterMs: number },
) =>
	query("relay_published", async () => {
		if (input.workIds.length === 0) return 0
		const rows = await db
			.update(t.outbox)
			.set({ nextDispatchAt: new Date(input.now.getTime() + input.redispatchAfterMs), relayToken: null, relayLeaseUntil: null })
			.where(and(inArray(t.outbox.id, [...input.workIds]), eq(t.outbox.relayToken, input.relayToken)))
			.returning({ id: t.outbox.id })
		return rows.length
	})

export const releaseRelay = (db: DbOrTx, input: { readonly workIds: ReadonlyArray<string>; readonly relayToken: string }) =>
	query("relay_release", async () => {
		if (input.workIds.length === 0) return
		await db
			.update(t.outbox)
			.set({ relayToken: null, relayLeaseUntil: null })
			.where(and(inArray(t.outbox.id, [...input.workIds]), eq(t.outbox.relayToken, input.relayToken)))
	})

/** Locks an OPEN work row of the given kind inside a processing transaction; undefined if gone or completed. */
export const lockOpenWork = async (tx: DbOrTx, workId: string, kind: OutboxKind) => {
	const [row] = await tx
		.select()
		.from(t.outbox)
		.where(and(eq(t.outbox.id, workId), eq(t.outbox.kind, kind), isNull(t.outbox.completedAt)))
		.for("update")
	return row
}

export const completeWork = (tx: DbOrTx, workId: string, now: Date) =>
	tx
		.update(t.outbox)
		.set({ completedAt: now, relayToken: null, relayLeaseUntil: null })
		.where(and(eq(t.outbox.id, workId), isNull(t.outbox.completedAt)))

export const scheduleWork = (
	tx: DbOrTx,
	input: { readonly kind: OutboxKind; readonly entityId: string; readonly generation: number; readonly availableAt: Date },
) =>
	tx
		.insert(t.outbox)
		.values(input)
		.onConflictDoNothing({ target: [t.outbox.kind, t.outbox.entityId, t.outbox.generation] })

export interface WorkStats {
	readonly openWork: number
	readonly oldestDueAgeMs: number
	readonly processing: number
	readonly retrying: number
	readonly deadLetters: number
	readonly unresolvedEvents: number
}

/** Operational view for alerts: backlog age and stuck states (WG-023/024). */
export const workStats = (db: DbOrTx, now: Date) =>
	query("work_stats", async (): Promise<WorkStats> => {
		const [work] = await db
			.select({ open: sql<number>`count(*)::int`, oldest: sql<Date | null>`min(${t.outbox.availableAt})` })
			.from(t.outbox)
			.where(and(isNull(t.outbox.completedAt), lte(t.outbox.availableAt, now)))
		const states = await db
			.select({ state: t.deliveries.state, n: sql<number>`count(*)::int` })
			.from(t.deliveries)
			.groupBy(t.deliveries.state)
		const [unresolved] = await db
			.select({ n: sql<number>`count(*)::int` })
			.from(t.events)
			.where(eq(t.events.routingState, "unresolved"))
		const count = (state: string) => states.find((s) => s.state === state)?.n ?? 0
		const oldest = work?.oldest ? new Date(work.oldest) : undefined
		return {
			openWork: work?.open ?? 0,
			oldestDueAgeMs: oldest ? Math.max(0, now.getTime() - oldest.getTime()) : 0,
			processing: count("processing"),
			retrying: count("retrying"),
			deadLetters: count("dead_letter"),
			unresolvedEvents: unresolved?.n ?? 0,
		}
	})
