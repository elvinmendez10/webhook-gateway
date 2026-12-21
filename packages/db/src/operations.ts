/**
 * WG-029 (AIR-1866) operator use cases: delivery replay and cancellation, emergency grant revoke and
 * restricted routing reprocess. Every mutation commits together with its audit record and work row.
 *
 * Authorization: an actor is either an org administrator (org + environment scope) or an application (its
 * own deliveries only). Anything outside the actor's scope is reported as `not_found`, so ids from other
 * tenants or environments cannot be probed. Revoke and reprocess are administrator-only.
 *
 * Replay keeps the delivery's identity (same id, so the same `webhook-id`) and its pinned subscription
 * revision (same URL; a different URL would be a new delivery policy). It starts a new cycle: cycle and
 * generation +1, attempt count reset, a fresh retry window. Already-sent requests can never be recalled:
 * cancel and revoke only stop attempts that have not started.
 */
import { and, eq, inArray, isNull, max, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseUnavailable, Environment } from "@webhook-gateway/contracts"
import { type Db, isUniqueViolation, query } from "./client.ts"
import * as t from "./schema.ts"

export type OperatorActor =
	| { readonly kind: "admin"; readonly id: string; readonly orgId: string; readonly environment: Environment }
	| { readonly kind: "app"; readonly id: string; readonly appId: string; readonly orgId: string; readonly environment: Environment }

export type OperationRejection =
	| "invalid_request"
	| "not_found"
	| "forbidden"
	| "in_progress"
	| "not_terminal"
	| "not_cancellable"
	| "not_eligible"
	| "grant_revoked"
	| "payload_unavailable"
	| "idempotency_conflict"

export type Rejected = { readonly _tag: "Rejected"; readonly reason: OperationRejection }
const reject = (reason: OperationRejection): Rejected => ({ _tag: "Rejected", reason })

const actorLabel = (actor: OperatorActor) => `${actor.kind}:${actor.id}`
const digestOf = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex")
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,200}$/
const validReason = (reason: string) => reason.trim().length >= 3 && reason.length <= 500

/** Loads a delivery with its application scope, locked, if the actor may act on it. */
const lockDeliveryInScope = async (tx: Parameters<Parameters<Db["transaction"]>[0]>[0], actor: OperatorActor, deliveryId: string) => {
	const [row] = await tx
		.select({ delivery: t.deliveries, orgId: t.applications.orgId, environment: t.applications.environment })
		.from(t.deliveries)
		.innerJoin(t.applications, eq(t.applications.id, t.deliveries.appId))
		.where(eq(t.deliveries.id, deliveryId))
		.for("update", { of: t.deliveries })
	if (!row || row.orgId !== actor.orgId || row.environment !== actor.environment) return undefined
	if (actor.kind === "app" && row.delivery.appId !== actor.appId) return undefined
	return row.delivery
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ---- Replay ------------------------------------------------------------------------------------------

export type ReplayResult =
	| {
			readonly _tag: "Replayed"
			readonly replayId: string
			readonly deliveryId: string
			readonly cycle: number
			/** True when this idempotency key had already produced this replay (nothing new was created). */
			readonly repeated: boolean
	  }
	| Rejected

export const replayDelivery = (
	db: Db,
	input: {
		readonly actor: OperatorActor
		readonly deliveryId: string
		readonly reason: string
		readonly idempotencyKey: string
		readonly now: Date
	},
): Effect.Effect<ReplayResult, DatabaseUnavailable> =>
	query("delivery_replay", async (): Promise<ReplayResult> => {
		if (!UUID.test(input.deliveryId) || !validReason(input.reason) || !IDEMPOTENCY_KEY.test(input.idempotencyKey))
			return reject("invalid_request")
		const requestDigest = digestOf({ op: "delivery.replay", deliveryId: input.deliveryId, reason: input.reason })
		try {
			return await db.transaction(async (tx): Promise<ReplayResult> => {
				const delivery = await lockDeliveryInScope(tx, input.actor, input.deliveryId)
				if (!delivery) return reject("not_found")

				const [previous] = await tx
					.select()
					.from(t.replayRequests)
					.where(and(eq(t.replayRequests.appId, delivery.appId), eq(t.replayRequests.idempotencyKey, input.idempotencyKey)))
				if (previous) {
					if (previous.requestDigest !== requestDigest) return reject("idempotency_conflict")
					return { _tag: "Replayed", replayId: previous.id, deliveryId: delivery.id, cycle: previous.cycle, repeated: true }
				}

				// Coordinating with an in-flight lease is deliberately not supported: wait for its outcome.
				if (delivery.state === "processing") return reject("in_progress")
				if (delivery.state === "pending" || delivery.state === "retrying") return reject("not_terminal")

				const [grant] = await tx
					.select({ revokedAt: t.eventGrants.revokedAt })
					.from(t.eventGrants)
					.where(and(eq(t.eventGrants.eventId, delivery.eventId), eq(t.eventGrants.appId, delivery.appId)))
				if (!grant || grant.revokedAt !== null) return reject("grant_revoked")
				if (delivery.body === null && delivery.bodyRef === null) return reject("payload_unavailable")

				const cycle = delivery.cycle + 1
				const generation = delivery.generation + 1
				await tx
					.update(t.deliveries)
					.set({
						state: "pending",
						cycle,
						generation,
						attemptCount: 0,
						cycleStartedAt: input.now,
						dueAt: input.now,
						deliveredAt: null,
						lastErrorCode: null,
						rateAdmittedAt: null,
					})
					.where(eq(t.deliveries.id, delivery.id))
				// A replay of a cancelled delivery may still have a stale open work row from the old cycle.
				await tx
					.update(t.outbox)
					.set({ completedAt: input.now })
					.where(and(eq(t.outbox.kind, "deliver"), eq(t.outbox.entityId, delivery.id), isNull(t.outbox.completedAt)))
				await tx.insert(t.outbox).values({ kind: "deliver", entityId: delivery.id, generation, availableAt: input.now })
				const [replay] = await tx
					.insert(t.replayRequests)
					.values({
						orgId: input.actor.orgId,
						environment: input.actor.environment,
						appId: delivery.appId,
						subscriptionId: delivery.subscriptionId,
						deliveryId: delivery.id,
						idempotencyKey: input.idempotencyKey,
						requestDigest,
						cycle,
						reason: input.reason,
						requestedBy: actorLabel(input.actor),
					})
					.returning({ id: t.replayRequests.id })
				await tx.insert(t.auditLog).values({
					orgId: input.actor.orgId,
					actor: actorLabel(input.actor),
					action: "delivery.replay",
					targetType: "delivery",
					targetId: delivery.id,
					safeMetadata: { cycle, previousState: delivery.state, replayId: replay!.id },
				})
				return { _tag: "Replayed", replayId: replay!.id, deliveryId: delivery.id, cycle, repeated: false }
			})
		} catch (error) {
			// The same key was concurrently used for a different delivery of this application.
			if (isUniqueViolation(error)) return reject("idempotency_conflict")
			throw error
		}
	})

// ---- Cancel ------------------------------------------------------------------------------------------

export type CancelResult = { readonly _tag: "Cancelled"; readonly deliveryId: string; readonly repeated: boolean } | Rejected

/** Cancels a pending/retrying delivery. Attempt records stay; a request already sent cannot be recalled. */
export const cancelDelivery = (
	db: Db,
	input: { readonly actor: OperatorActor; readonly deliveryId: string; readonly reason: string; readonly now: Date },
): Effect.Effect<CancelResult, DatabaseUnavailable> =>
	query("delivery_cancel", async (): Promise<CancelResult> => {
		if (!UUID.test(input.deliveryId) || !validReason(input.reason)) return reject("invalid_request")
		return db.transaction(async (tx): Promise<CancelResult> => {
			const delivery = await lockDeliveryInScope(tx, input.actor, input.deliveryId)
			if (!delivery) return reject("not_found")
			if (delivery.state === "cancelled") return { _tag: "Cancelled", deliveryId: delivery.id, repeated: true }
			if (delivery.state === "processing") return reject("in_progress")
			if (delivery.state === "delivered" || delivery.state === "dead_letter") return reject("not_cancellable")
			await tx
				.update(t.deliveries)
				.set({ state: "cancelled", lastErrorCode: "cancelled_by_operator", rateAdmittedAt: null })
				.where(eq(t.deliveries.id, delivery.id))
			await tx
				.update(t.outbox)
				.set({ completedAt: input.now })
				.where(and(eq(t.outbox.kind, "deliver"), eq(t.outbox.entityId, delivery.id), isNull(t.outbox.completedAt)))
			await tx.insert(t.auditLog).values({
				orgId: input.actor.orgId,
				actor: actorLabel(input.actor),
				action: "delivery.cancel",
				targetType: "delivery",
				targetId: delivery.id,
				safeMetadata: { previousState: delivery.state, cycle: delivery.cycle },
			})
			return { _tag: "Cancelled", deliveryId: delivery.id, repeated: false }
		})
	})

// ---- Emergency revoke --------------------------------------------------------------------------------

export type RevokeResult =
	| {
			readonly _tag: "Revoked"
			readonly grantsRevoked: number
			readonly deliveriesCancelled: number
			/** Requests in flight right now cannot be recalled; they get no further attempts. */
			readonly inFlight: number
	  }
	| Rejected

/**
 * Revokes an application's grants (all of them, or for specific events) and cancels its pending/retrying
 * deliveries for those events in the same transaction. Grants are kept as revoked rows, so neither new
 * attempts nor replays can use them. Future events are governed by ownership and subscriptions (pause the
 * subscriptions or suspend the application to stop new routing).
 */
export const revokeAppGrants = (
	db: Db,
	input: {
		readonly actor: OperatorActor
		readonly appId: string
		readonly eventIds?: ReadonlyArray<string>
		readonly reason: string
		readonly now: Date
	},
): Effect.Effect<RevokeResult, DatabaseUnavailable> =>
	query("grants_revoke", async (): Promise<RevokeResult> => {
		if (input.actor.kind !== "admin") return reject("forbidden")
		if (!UUID.test(input.appId) || !validReason(input.reason)) return reject("invalid_request")
		if (input.eventIds && (input.eventIds.length === 0 || input.eventIds.length > 1_000 || !input.eventIds.every((id) => UUID.test(id))))
			return reject("invalid_request")
		const actor = input.actor
		return db.transaction(async (tx): Promise<RevokeResult> => {
			const [app] = await tx
				.select({ orgId: t.applications.orgId, environment: t.applications.environment })
				.from(t.applications)
				.where(eq(t.applications.id, input.appId))
			if (!app || app.orgId !== actor.orgId || app.environment !== actor.environment) return reject("not_found")

			const eventScope = input.eventIds ? inArray(t.eventGrants.eventId, [...input.eventIds]) : undefined
			const revoked = await tx
				.update(t.eventGrants)
				.set({ revokedAt: input.now })
				.where(and(eq(t.eventGrants.appId, input.appId), isNull(t.eventGrants.revokedAt), eventScope))
				.returning({ eventId: t.eventGrants.eventId })

			// Every revoked grant (now or earlier) of this app in scope: no pending/retrying delivery may survive.
			const revokedEvents = tx
				.select({ eventId: t.eventGrants.eventId })
				.from(t.eventGrants)
				.where(and(eq(t.eventGrants.appId, input.appId), sql`${t.eventGrants.revokedAt} is not null`, eventScope))
			const cancelled = await tx
				.update(t.deliveries)
				.set({ state: "cancelled", lastErrorCode: "grant_revoked", rateAdmittedAt: null })
				.where(
					and(
						eq(t.deliveries.appId, input.appId),
						inArray(t.deliveries.state, ["pending", "retrying"]),
						inArray(t.deliveries.eventId, revokedEvents),
					),
				)
				.returning({ id: t.deliveries.id })
			if (cancelled.length > 0)
				await tx
					.update(t.outbox)
					.set({ completedAt: input.now })
					.where(
						and(
							eq(t.outbox.kind, "deliver"),
							inArray(
								t.outbox.entityId,
								cancelled.map((d) => d.id),
							),
							isNull(t.outbox.completedAt),
						),
					)
			const [inFlight] = await tx
				.select({ n: sql<number>`count(*)::int` })
				.from(t.deliveries)
				.where(and(eq(t.deliveries.appId, input.appId), eq(t.deliveries.state, "processing"), inArray(t.deliveries.eventId, revokedEvents)))

			await tx.insert(t.auditLog).values({
				orgId: actor.orgId,
				actor: actorLabel(actor),
				action: "grants.revoke",
				targetType: "application",
				targetId: input.appId,
				safeMetadata: {
					scope: input.eventIds ? "events" : "all",
					grantsRevoked: revoked.length,
					deliveriesCancelled: cancelled.length,
					inFlight: inFlight?.n ?? 0,
				},
			})
			return { _tag: "Revoked", grantsRevoked: revoked.length, deliveriesCancelled: cancelled.length, inFlight: inFlight?.n ?? 0 }
		})
	})

// ---- Routing reprocess -------------------------------------------------------------------------------

export type ReprocessResult =
	| { readonly _tag: "Reprocessing"; readonly eventId: string; readonly routingWorkId: string; readonly repeated: boolean }
	| Rejected

/**
 * Administrator-only: sends a quarantined or unresolved event through routing again after the cause was
 * corrected (ownership bound, alias approved, adapter fixed). Routing re-normalizes from the stored payload
 * and re-checks ownership; it may end in the same state if nothing changed. Routed events are not
 * reprocessed: use delivery replay for those.
 */
export const reprocessEvent = (
	db: Db,
	input: {
		readonly actor: OperatorActor
		readonly eventId: string
		readonly reason: string
		readonly idempotencyKey: string
		readonly now: Date
	},
): Effect.Effect<ReprocessResult, DatabaseUnavailable> =>
	query("event_reprocess", async (): Promise<ReprocessResult> => {
		if (input.actor.kind !== "admin") return reject("forbidden")
		if (!UUID.test(input.eventId) || !validReason(input.reason) || !IDEMPOTENCY_KEY.test(input.idempotencyKey))
			return reject("invalid_request")
		const actor = input.actor
		const requestDigest = digestOf({ op: "event.reprocess", eventId: input.eventId, reason: input.reason })
		try {
			return await db.transaction(async (tx): Promise<ReprocessResult> => {
				const [event] = await tx.select().from(t.events).where(eq(t.events.id, input.eventId)).for("update")
				if (!event || event.orgId !== actor.orgId || event.environment !== actor.environment) return reject("not_found")

				const [previous] = await tx
					.select()
					.from(t.reprocessRequests)
					.where(and(eq(t.reprocessRequests.orgId, actor.orgId), eq(t.reprocessRequests.idempotencyKey, input.idempotencyKey)))
				if (previous) {
					if (previous.requestDigest !== requestDigest) return reject("idempotency_conflict")
					return { _tag: "Reprocessing", eventId: event.id, routingWorkId: previous.routingWorkId, repeated: true }
				}
				if (event.routingState !== "quarantined" && event.routingState !== "unresolved") return reject("not_eligible")

				const [last] = await tx
					.select({ generation: max(t.outbox.generation) })
					.from(t.outbox)
					.where(and(eq(t.outbox.kind, "route_event"), eq(t.outbox.entityId, event.id)))
				const [work] = await tx
					.insert(t.outbox)
					.values({ kind: "route_event", entityId: event.id, generation: (last?.generation ?? 0) + 1, availableAt: input.now })
					.returning({ id: t.outbox.id })
				await tx.update(t.events).set({ routingState: "pending", quarantineReason: null }).where(eq(t.events.id, event.id))
				await tx.insert(t.reprocessRequests).values({
					orgId: actor.orgId,
					environment: actor.environment,
					eventId: event.id,
					idempotencyKey: input.idempotencyKey,
					requestDigest,
					routingWorkId: work!.id,
					previousState: event.routingState,
					reason: input.reason,
					requestedBy: actorLabel(actor),
				})
				await tx.insert(t.auditLog).values({
					orgId: actor.orgId,
					actor: actorLabel(actor),
					action: "event.reprocess",
					targetType: "event",
					targetId: event.id,
					// Quarantine reasons are codes and field paths, never payload values.
					safeMetadata: { previousState: event.routingState, previousReason: event.quarantineReason, routingWorkId: work!.id },
				})
				return { _tag: "Reprocessing", eventId: event.id, routingWorkId: work!.id, repeated: false }
			})
		} catch (error) {
			if (isUniqueViolation(error)) return reject("idempotency_conflict")
			throw error
		}
	})
