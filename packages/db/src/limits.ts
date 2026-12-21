/**
 * WG-028 (AIR-1865) destination isolation: concurrency, throughput and circuit breaker, enforced in PostgreSQL.
 *
 * Why PostgreSQL and not a Redis limiter: the claim already runs in a PostgreSQL transaction that locks the
 * delivery; locking the destination's `destination_limits` row in the same transaction makes the limit checks
 * and the claim atomic across every worker replica, with no extra Redis commands (Upstash bills per command)
 * and no second system that could disagree with the claim. Contention is one row per destination, held for a
 * few milliseconds, which is negligible at the per-destination rates involved (single-digit sends/second).
 *
 * If PostgreSQL is unavailable, claims fail before any HTTP request and the queue retries them later
 * (deliveries stop safely). Ingress needs the same database to accept work, so "limiter down" never makes
 * ingress accept work it could not deliver later; Redis outages do not affect limits at all.
 *
 * Fairness: a deferred delivery is rescheduled as a new work generation (no attempt consumed) and its
 * consumer slot is freed immediately, so a slow, failing or flooded destination holds at most
 * `max_concurrency` in-flight requests across the fleet and never blocks other destinations' work.
 */
import { and, count, eq, gt } from "drizzle-orm"
import type { TransportResult } from "@webhook-gateway/core"
import { type Db, query } from "./client.ts"
import * as t from "./schema.ts"

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0]

export type DeferReason = "breaker_open" | "destination_busy" | "rate_limited"

export type Admission =
	| { readonly _tag: "Admit" }
	| { readonly _tag: "Defer"; readonly reason: DeferReason; readonly until: Date; readonly reservedSlot?: Date }

export interface AdmissionOptions {
	/** Recheck delay when the destination is at its concurrency cap or a half-open probe is in flight. */
	readonly busyRecheckMs?: number
	/** How long a reserved rate slot stays valid after its time (relay pickup latency). */
	readonly slotGraceMs?: number
	readonly random?: () => number
}

const EPOCH = new Date(0)

const lockLimits = async (tx: Tx, destinationId: string) => {
	// The first slot is in the past, so a destination's first send is never deferred by clock skew between
	// the worker's `now` and the database's now().
	await tx.insert(t.destinationLimits).values({ destinationId, nextSlotAt: EPOCH }).onConflictDoNothing()
	const [row] = await tx.select().from(t.destinationLimits).where(eq(t.destinationLimits.destinationId, destinationId)).for("update")
	return row!
}

const jittered = (base: Date, spreadMs: number, random: () => number) => new Date(base.getTime() + Math.floor(random() * spreadMs))

/**
 * Decides, inside the claim transaction, whether a delivery to `destinationId` may start now.
 * `admittedAt` is the slot this delivery reserved on an earlier rate deferral (it is not re-charged).
 */
export const admitToDestination = async (
	tx: Tx,
	input: { readonly destinationId: string; readonly admittedAt: Date | null; readonly now: Date },
	options: AdmissionOptions = {},
): Promise<Admission> => {
	const random = options.random ?? Math.random
	const busyMs = options.busyRecheckMs ?? 1_000
	const limits = await lockLimits(tx, input.destinationId)
	const now = input.now

	let breaker = limits.breakerState
	if (breaker === "open") {
		if (limits.openUntil!.getTime() > now.getTime()) {
			// Spread the wake-ups so they do not all return at the exact end of the cool-down.
			return { _tag: "Defer", reason: "breaker_open", until: jittered(limits.openUntil!, Math.min(limits.coolDownMs, 5_000), random) }
		}
		breaker = "half_open"
		await tx
			.update(t.destinationLimits)
			.set({ breakerState: "half_open", openUntil: null })
			.where(eq(t.destinationLimits.destinationId, input.destinationId))
	}

	const [inFlight] = await tx
		.select({ n: count() })
		.from(t.deliveries)
		.innerJoin(t.subscriptionVersions, eq(t.subscriptionVersions.id, t.deliveries.subscriptionVersionId))
		.where(
			and(
				eq(t.subscriptionVersions.destinationId, input.destinationId),
				eq(t.deliveries.state, "processing"),
				gt(t.deliveries.leaseUntil, now),
			),
		)
	const cap = breaker === "half_open" ? 1 : limits.maxConcurrency
	if ((inFlight?.n ?? 0) >= cap) {
		return { _tag: "Defer", reason: "destination_busy", until: jittered(new Date(now.getTime() + busyMs), busyMs / 2, random) }
	}

	const intervalMs = 1000 / limits.ratePerSecond
	const where = eq(t.destinationLimits.destinationId, input.destinationId)
	// Hard spacing on actual starts: reserved slots order the backlog and pick wake-up times, but deliveries
	// can come back late (relay latency, busy consumers), so two admissions are never closer than 1/rate.
	const spacedAt = limits.lastAdmittedAt ? limits.lastAdmittedAt.getTime() + Math.floor(intervalMs) : 0
	const admit = async (): Promise<Admission> => {
		await tx.update(t.destinationLimits).set({ lastAdmittedAt: now }).where(where)
		return { _tag: "Admit" }
	}

	if (input.admittedAt !== null) {
		const age = now.getTime() - input.admittedAt.getTime()
		// Holds a reserved slot from an earlier deferral: not charged twice. A slot left unused for longer
		// than the grace window (breaker opened or destination stayed busy meanwhile) is forfeited and the
		// delivery queues again, so stale slots can never pile up.
		if (age < 0) return { _tag: "Defer", reason: "rate_limited", until: input.admittedAt, reservedSlot: input.admittedAt }
		if (age <= (options.slotGraceMs ?? 10_000)) {
			if (now.getTime() >= spacedAt) return admit()
			// Late arrivals contending for the same moment: keep the slot, retry just after the spacing point.
			const until = jittered(new Date(spacedAt), intervalMs, random)
			return { _tag: "Defer", reason: "rate_limited", until, reservedSlot: input.admittedAt }
		}
	}
	// GCRA with no burst: slots are spaced 1/rate apart; reserving one moves the schedule forward.
	const slot = new Date(Math.max(limits.nextSlotAt.getTime(), now.getTime(), spacedAt))
	await tx
		.update(t.destinationLimits)
		.set({ nextSlotAt: new Date(slot.getTime() + intervalMs) })
		.where(where)
	if (slot.getTime() <= now.getTime()) return admit()
	return { _tag: "Defer", reason: "rate_limited", until: slot, reservedSlot: slot }
}

export type BreakerSignal = "success" | "failure" | "neutral"

/**
 * Network errors, timeouts and 5xx mean the destination is unhealthy. 429 is handled by Retry-After and does
 * not trip the breaker. Any other response proves the destination is reachable.
 */
export const breakerSignalFor = (result: TransportResult): BreakerSignal => {
	if (result._tag === "LocalError") return "neutral"
	if (result._tag !== "Response") return "failure"
	if (result.status >= 500) return "failure"
	if (result.status === 429) return "neutral"
	return "success"
}

export type BreakerTransition = "opened" | "closed" | undefined

/** Applies one attempt's health signal to the destination's breaker (same transaction as the outcome). */
export const recordDestinationHealth = async (
	tx: Tx,
	input: { readonly destinationId: string; readonly signal: BreakerSignal; readonly now: Date },
): Promise<BreakerTransition> => {
	if (input.signal === "neutral") return undefined
	const limits = await lockLimits(tx, input.destinationId)
	const where = eq(t.destinationLimits.destinationId, input.destinationId)
	if (input.signal === "success") {
		if (limits.breakerState === "closed" && limits.consecutiveFailures === 0) return undefined
		await tx.update(t.destinationLimits).set({ breakerState: "closed", openUntil: null, consecutiveFailures: 0 }).where(where)
		return limits.breakerState === "closed" ? undefined : "closed"
	}
	const failures = limits.consecutiveFailures + 1
	const shouldOpen = limits.breakerState === "half_open" || (limits.breakerState === "closed" && failures >= limits.failureThreshold)
	if (shouldOpen) {
		await tx
			.update(t.destinationLimits)
			.set({ breakerState: "open", openUntil: new Date(input.now.getTime() + limits.coolDownMs), consecutiveFailures: failures })
			.where(where)
		return "opened"
	}
	await tx.update(t.destinationLimits).set({ consecutiveFailures: failures }).where(where)
	return undefined
}

export interface DestinationLimitsInput {
	readonly maxConcurrency?: number
	readonly ratePerSecond?: number
	readonly failureThreshold?: number
	readonly coolDownMs?: number
}

/** Sets per-destination limits (defaults: concurrency 3, 5/s, breaker after 5 failures, 60s cool-down). */
export const setDestinationLimits = (db: Db, destinationId: string, limits: DestinationLimitsInput) =>
	query("destination_limits_set", () =>
		db
			.insert(t.destinationLimits)
			.values({ destinationId, nextSlotAt: EPOCH, ...limits })
			.onConflictDoUpdate({ target: t.destinationLimits.destinationId, set: { ...limits } })
			.then(() => undefined),
	)

/** Breaker state for operators and tests. */
export const destinationHealth = (db: Db, destinationId: string) =>
	query("destination_health", () =>
		db
			.select({
				breakerState: t.destinationLimits.breakerState,
				consecutiveFailures: t.destinationLimits.consecutiveFailures,
				openUntil: t.destinationLimits.openUntil,
			})
			.from(t.destinationLimits)
			.where(eq(t.destinationLimits.destinationId, destinationId))
			.then((rows) => rows[0] ?? { breakerState: "closed", consecutiveFailures: 0, openUntil: null }),
	)
