/**
 * WG-025 (AIR-1858) delivery claims and outcomes, WG-023 (AIR-1853) lease recovery.
 *
 * Claim (one transaction, committed BEFORE any HTTP request):
 *   lock open work row + delivery → re-check grant, subscription enabled, destination enabled and host,
 *   body present → state processing, unique lease token, lease expiry, attempt_count+1, started attempt row.
 *   Revoked grant → cancelled. Paused subscription/destination → no attempt; re-checked in a later generation.
 * Outcome (one transaction, guarded by lease token + processing state): finish the attempt, move the
 *   delivery (delivered / retrying / dead_letter), complete the current work row and, on retry, schedule
 *   the next generation. A stale lease token changes nothing.
 * Isolation (WG-028): after the checks above, the destination's limits row is locked and the breaker,
 *   concurrency and rate are checked atomically (see limits.ts). A deferred delivery gets a new work
 *   generation at the time it may run; no attempt is started or counted.
 * Recovery: an expired lease becomes an "uncertain" attempt; the delivery is retried (same stable
 *   webhook-id) or dead-lettered when the attempt budget is spent, and its open work row is re-offered.
 */
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseUnavailable } from "@webhook-gateway/contracts"
import { attemptOutcomeFor, type Decision, type TransportResult, transition, transitionFor } from "@webhook-gateway/core"
import { type Db, query } from "./client.ts"
import * as t from "./schema.ts"
import { admitToDestination, type BreakerTransition, breakerSignalFor, type DeferReason, recordDestinationHealth } from "./limits.ts"
import { completeWork, lockOpenWork, scheduleWork } from "./work.ts"

export type ClaimResult =
	| { readonly _tag: "Stale" }
	| { readonly _tag: "Waiting"; readonly reason: "not_due" | "paused" | DeferReason; readonly recheckAt?: Date }
	| { readonly _tag: "Cancelled" }
	| {
			readonly _tag: "Claimed"
			readonly deliveryId: string
			readonly leaseToken: string
			readonly cycle: number
			readonly attempt: number
			readonly firstAttemptAt: Date
			readonly url: string
			readonly body: string | null
			readonly bodyRef: string | null
			readonly bodyScope: string
			readonly secretRef: string
			readonly destinationId: string
	  }

export const claimDelivery = (
	db: Db,
	input: {
		readonly workId: string
		readonly now: Date
		readonly leaseMs: number
		readonly pausedRecheckMs?: number
		readonly busyRecheckMs?: number
		readonly random?: () => number
	},
): Effect.Effect<ClaimResult, DatabaseUnavailable> =>
	query("delivery_claim", () =>
		db.transaction(async (tx): Promise<ClaimResult> => {
			const work = await lockOpenWork(tx, input.workId, "deliver")
			if (!work) return { _tag: "Stale" }
			const [delivery] = await tx.select().from(t.deliveries).where(eq(t.deliveries.id, work.entityId)).for("update")
			if (!delivery) return { _tag: "Stale" }
			if (delivery.state === "delivered" || delivery.state === "dead_letter" || delivery.state === "cancelled") {
				await completeWork(tx, input.workId, input.now)
				return { _tag: "Stale" }
			}
			// Another worker holds an unexpired claim (or recovery will release it): never double-claim.
			if (transition(delivery.state as never, "claim") === undefined) return { _tag: "Stale" }
			if (delivery.dueAt.getTime() > input.now.getTime()) return { _tag: "Waiting", reason: "not_due" }

			const [context] = await tx
				.select({
					appStatus: t.applications.status,
					subscriptionEnabled: t.subscriptions.enabled,
					url: t.subscriptionVersions.url,
					secretRef: t.subscriptionVersions.secretRef,
					destinationId: t.destinations.id,
					destinationEnabled: t.destinations.enabled,
					approvedHost: t.destinations.approvedHost,
					grantApp: t.eventGrants.appId,
				})
				.from(t.subscriptionVersions)
				.innerJoin(t.subscriptions, eq(t.subscriptions.id, t.subscriptionVersions.subscriptionId))
				.innerJoin(t.applications, eq(t.applications.id, t.subscriptions.appId))
				.innerJoin(t.destinations, eq(t.destinations.id, t.subscriptionVersions.destinationId))
				.leftJoin(
					t.eventGrants,
					and(eq(t.eventGrants.eventId, delivery.eventId), eq(t.eventGrants.appId, delivery.appId), isNull(t.eventGrants.revokedAt)),
				)
				.where(eq(t.subscriptionVersions.id, delivery.subscriptionVersionId))

			if (!context || !context.grantApp) {
				await tx.update(t.deliveries).set({ state: "cancelled", lastErrorCode: "grant_revoked" }).where(eq(t.deliveries.id, delivery.id))
				await completeWork(tx, input.workId, input.now)
				return { _tag: "Cancelled" }
			}
			const hostOk = (() => {
				try {
					return new URL(context.url).hostname.toLowerCase() === context.approvedHost
				} catch {
					return false
				}
			})()
			if (context.appStatus !== "active" || !context.subscriptionEnabled || !context.destinationEnabled || !hostOk) {
				const recheckAt = new Date(input.now.getTime() + (input.pausedRecheckMs ?? 5 * 60_000))
				const generation = delivery.generation + 1
				await tx.update(t.deliveries).set({ generation }).where(eq(t.deliveries.id, delivery.id))
				await completeWork(tx, input.workId, input.now)
				await scheduleWork(tx, { kind: "deliver", entityId: delivery.id, generation, availableAt: recheckAt })
				return { _tag: "Waiting", reason: "paused", recheckAt }
			}
			if (delivery.body === null && delivery.bodyRef === null) {
				await tx.update(t.deliveries).set({ state: "cancelled", lastErrorCode: "body_missing" }).where(eq(t.deliveries.id, delivery.id))
				await completeWork(tx, input.workId, input.now)
				return { _tag: "Cancelled" }
			}

			const admission = await admitToDestination(
				tx,
				{ destinationId: context.destinationId, admittedAt: delivery.rateAdmittedAt, now: input.now },
				{
					...(input.busyRecheckMs !== undefined ? { busyRecheckMs: input.busyRecheckMs } : {}),
					...(input.random ? { random: input.random } : {}),
				},
			)
			if (admission._tag === "Defer") {
				const generation = delivery.generation + 1
				await tx
					.update(t.deliveries)
					.set({ generation, ...(admission.reservedSlot ? { rateAdmittedAt: admission.reservedSlot } : {}) })
					.where(eq(t.deliveries.id, delivery.id))
				await completeWork(tx, input.workId, input.now)
				await scheduleWork(tx, { kind: "deliver", entityId: delivery.id, generation, availableAt: admission.until })
				return { _tag: "Waiting", reason: admission.reason, recheckAt: admission.until }
			}

			const leaseToken = crypto.randomUUID()
			const attempt = delivery.attemptCount + 1
			await tx
				.update(t.deliveries)
				.set({
					state: "processing",
					leaseToken,
					leaseUntil: new Date(input.now.getTime() + input.leaseMs),
					attemptCount: attempt,
					rateAdmittedAt: null,
				})
				.where(eq(t.deliveries.id, delivery.id))
			await tx
				.insert(t.deliveryAttempts)
				.values({ deliveryId: delivery.id, cycle: delivery.cycle, attemptNumber: attempt, startedAt: input.now })
			return {
				_tag: "Claimed",
				deliveryId: delivery.id,
				leaseToken,
				cycle: delivery.cycle,
				attempt,
				// Max age counts from the start of this cycle, so a replayed delivery gets a fresh retry window.
				firstAttemptAt: delivery.cycleStartedAt,
				url: context.url,
				body: delivery.body,
				bodyRef: delivery.bodyRef,
				bodyScope: `delivery:${delivery.eventId}:${delivery.subscriptionVersionId}`,
				secretRef: context.secretRef,
				destinationId: context.destinationId,
			}
		}),
	)

const errorCodeOf = (result: TransportResult) =>
	result._tag === "LocalError"
		? result.reason
		: result._tag === "Response"
			? result.status >= 200 && result.status < 300
				? null
				: `http_${result.status}`
			: `network_${result.reason}`

export const recordDeliveryOutcome = (
	db: Db,
	input: {
		readonly workId: string
		readonly claim: Extract<ClaimResult, { _tag: "Claimed" }>
		readonly result: TransportResult
		readonly decision: Decision
		readonly now: Date
		readonly pausedRecheckMs?: number
	},
): Effect.Effect<{ readonly status: "recorded" | "stale_lease"; readonly breaker?: BreakerTransition }, DatabaseUnavailable> =>
	query("delivery_outcome", () =>
		db.transaction(async (tx) => {
			const { claim, decision, result, now } = input
			const next = transition("processing", transitionFor(decision))!
			const retryAt =
				decision._tag === "Retry"
					? decision.dueAt
					: decision._tag === "PauseDestination"
						? new Date(now.getTime() + (input.pausedRecheckMs ?? 5 * 60_000))
						: undefined
			const updated = await tx
				.update(t.deliveries)
				.set({
					state: next,
					leaseToken: null,
					leaseUntil: null,
					deliveredAt: next === "delivered" ? now : null,
					lastErrorCode: decision._tag === "DeadLetter" ? decision.reason : errorCodeOf(result),
					...(retryAt ? { dueAt: retryAt, generation: sql`${t.deliveries.generation} + 1` } : {}),
				})
				.where(
					and(eq(t.deliveries.id, claim.deliveryId), eq(t.deliveries.leaseToken, claim.leaseToken), eq(t.deliveries.state, "processing")),
				)
				.returning({ generation: t.deliveries.generation })
			const row = updated[0]
			if (!row) return { status: "stale_lease" as const }

			await tx
				.update(t.deliveryAttempts)
				.set({
					finishedAt: now,
					outcome: attemptOutcomeFor(decision),
					httpStatus: result._tag === "Response" ? result.status : null,
					elapsedMs: result.durationMs,
					errorCode: errorCodeOf(result),
				})
				.where(
					and(
						eq(t.deliveryAttempts.deliveryId, claim.deliveryId),
						eq(t.deliveryAttempts.cycle, claim.cycle),
						eq(t.deliveryAttempts.attemptNumber, claim.attempt),
					),
				)
			await completeWork(tx, input.workId, now)
			if (retryAt) await scheduleWork(tx, { kind: "deliver", entityId: claim.deliveryId, generation: row.generation, availableAt: retryAt })
			if (decision._tag === "PauseDestination") {
				await tx.update(t.destinations).set({ enabled: false }).where(eq(t.destinations.id, claim.destinationId))
				await tx.insert(t.auditLog).values({
					orgId: null,
					actor: "worker",
					action: "destination.pause",
					targetType: "destination",
					targetId: claim.destinationId,
					safeMetadata: { reason: decision.reason },
				})
			}
			const breaker = await recordDestinationHealth(tx, { destinationId: claim.destinationId, signal: breakerSignalFor(result), now })
			return { status: "recorded" as const, ...(breaker ? { breaker } : {}) }
		}),
	)

/** WG-023: expired claims → uncertain attempt → retrying (or dead_letter when the budget is spent). */
export const recoverExpiredLeases = (db: Db, input: { readonly now: Date; readonly maxAttempts: number; readonly limit?: number }) =>
	query("recover_leases", () =>
		db.transaction(async (tx) => {
			const expired = await tx
				.select()
				.from(t.deliveries)
				.where(and(eq(t.deliveries.state, "processing"), lt(t.deliveries.leaseUntil, input.now)))
				.limit(input.limit ?? 100)
				.for("update", { skipLocked: true })
			let retried = 0
			let deadLettered = 0
			for (const delivery of expired) {
				const exhausted = delivery.attemptCount >= input.maxAttempts
				// oxlint-disable-next-line no-await-in-loop -- rows locked in this transaction
				await tx
					.update(t.deliveryAttempts)
					.set({ finishedAt: input.now, outcome: "uncertain", errorCode: "lease_expired" })
					.where(
						and(
							eq(t.deliveryAttempts.deliveryId, delivery.id),
							eq(t.deliveryAttempts.cycle, delivery.cycle),
							isNull(t.deliveryAttempts.finishedAt),
						),
					)
				// oxlint-disable-next-line no-await-in-loop -- rows locked in this transaction
				await tx
					.update(t.deliveries)
					.set({
						state: exhausted ? "dead_letter" : "retrying",
						leaseToken: null,
						leaseUntil: null,
						dueAt: input.now,
						lastErrorCode: exhausted ? "retry_budget_exhausted" : "uncertain_outcome",
					})
					.where(eq(t.deliveries.id, delivery.id))
				// The delivery's open work row is re-offered promptly (relay bumps its dispatch version).
				// oxlint-disable-next-line no-await-in-loop -- rows locked in this transaction
				const open = await tx
					.update(t.outbox)
					.set(exhausted ? { completedAt: input.now } : { nextDispatchAt: input.now, availableAt: input.now })
					.where(and(eq(t.outbox.kind, "deliver"), eq(t.outbox.entityId, delivery.id), isNull(t.outbox.completedAt)))
					.returning({ id: t.outbox.id })
				if (!exhausted && open.length === 0) {
					const generation = delivery.generation + 1
					// oxlint-disable-next-line no-await-in-loop -- rows locked in this transaction
					await tx.update(t.deliveries).set({ generation }).where(eq(t.deliveries.id, delivery.id))
					// oxlint-disable-next-line no-await-in-loop -- rows locked in this transaction
					await scheduleWork(tx, { kind: "deliver", entityId: delivery.id, generation, availableAt: input.now })
				}
				if (exhausted) deadLettered++
				else retried++
			}
			return { retried, deadLettered }
		}),
	)

/** Deliveries of a list of ids, for tests and operators (no bodies). */
export const deliverySummaries = (db: Db, ids: ReadonlyArray<string>) =>
	query("delivery_summaries", () =>
		db
			.select({
				id: t.deliveries.id,
				state: t.deliveries.state,
				attemptCount: t.deliveries.attemptCount,
				lastErrorCode: t.deliveries.lastErrorCode,
			})
			.from(t.deliveries)
			.where(inArray(t.deliveries.id, [...ids])),
	)
