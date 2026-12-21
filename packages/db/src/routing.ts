/**
 * WG-022 (AIR-1849): authorized routing.
 *
 * Outside any transaction: load the event, decrypt its payload, re-normalize it with the provider adapter
 * (the stored bytes are the source of truth), resolve ownership and select matching subscriptions.
 * Then ONE transaction with the work row and event locked:
 *   Owned      → grants for every authorized owner; one delivery per matching subscription of THOSE owners
 *                (body serialized once, pinned to the subscription revision); one delivery work row per
 *                newly inserted delivery; event → routed (or ignored when nothing matched)
 *   Pending    → retry routing in a new work generation (backoff), until maxPendingMs → unresolved
 *   Quarantine → event → quarantined with the reason
 * The routing work row is completed in the same transaction. Rerouting never duplicates deliveries.
 */
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { type ExternalKey, type NormalizedEvent, serializeEnvelope, type SourceRecord } from "@webhook-gateway/contracts"
import {
	type ActiveSubscription,
	matchesSubscription,
	type PayloadStore,
	type ProviderRegistry,
	resolveOwnership,
	type Resolution,
	type StoredPayload,
	type TokenIssuer,
} from "@webhook-gateway/core"
import { type Db, query } from "./client.ts"
import { makeOwnershipStore } from "./ownership.ts"
import { findSourceByPublicId } from "./sources.ts"
import { listActiveSubscriptions } from "./subscriptions.ts"
import * as t from "./schema.ts"
import { completeWork, lockOpenWork, scheduleWork } from "./work.ts"

export interface RoutingDeps {
	readonly db: Db
	readonly payloads: PayloadStore["Service"]
	readonly registry: ProviderRegistry["Service"]
	readonly issuer: TokenIssuer
	/** Unresolved owners are retried until this age, then the event is marked unresolved. Spec: 15 minutes. */
	readonly maxPendingMs?: number
	readonly retryDelayMs?: number
}

export type RouteResult =
	| { readonly _tag: "Stale" }
	| { readonly _tag: "Routed"; readonly deliveries: number; readonly state: "routed" | "ignored" }
	| { readonly _tag: "Rescheduled"; readonly availableAt: Date }
	| { readonly _tag: "Terminal"; readonly state: "unresolved" | "quarantined"; readonly reason: string }

/** Projection policies. "standard": the normalized provider data; "minimal": identifiers only. */
const project = (event: NormalizedEvent, projection: string): Record<string, unknown> =>
	projection === "minimal" ? {} : (event.data as Record<string, unknown>)

type Plan =
	| {
			readonly kind: "owned"
			readonly resolution: Extract<Resolution, { _tag: "Owned" }>
			readonly matches: ReadonlyArray<ActiveSubscription & { body: string | null; bodyRef: string | null }>
	  }
	| { readonly kind: "pending" }
	| { readonly kind: "quarantine"; readonly reason: string }

export const routeEvent = (
	deps: RoutingDeps,
	input: { readonly workId: string; readonly now: Date },
): Effect.Effect<RouteResult, unknown> =>
	Effect.gen(function* () {
		const { db } = deps
		const [work] = yield* query("route_load_work", () =>
			db
				.select()
				.from(t.outbox)
				.where(and(eq(t.outbox.id, input.workId), eq(t.outbox.kind, "route_event"))),
		)
		if (!work || work.completedAt) return { _tag: "Stale" } as RouteResult
		const [event] = yield* query("route_load_event", () =>
			db
				.select({ e: t.events, publicId: t.sources.publicId })
				.from(t.events)
				.innerJoin(t.sources, eq(t.events.sourceId, t.sources.id))
				.where(eq(t.events.id, work.entityId)),
		)
		if (!event) return { _tag: "Stale" } as RouteResult
		const source = (yield* findSourceByPublicId(db, event.publicId)).pipe((o) => (o._tag === "Some" ? o.value : undefined)) as SourceRecord

		// --- decide (no transaction held) ---
		const plan: Plan = yield* Effect.gen(function* () {
			const stored: StoredPayload = event.e.rawPayload
				? { _tag: "Inline", ciphertext: new Uint8Array(event.e.rawPayload) }
				: { _tag: "File", ref: event.e.payloadRef ?? "" }
			const bytes = yield* deps.payloads.get(stored, { scope: `${source.id}:${event.e.externalKey}` }).pipe(Effect.option)
			if (bytes._tag === "None") return { kind: "quarantine", reason: "payload_unreadable" } as Plan
			const adapter = deps.registry.get(source.provider)
			if (adapter._tag === "None") return { kind: "quarantine", reason: "provider_unavailable" } as Plan
			const outcome = yield* adapter.value.normalize(
				{ externalKey: event.e.externalKey as ExternalKey, signedAt: undefined, body: bytes.value },
				source,
			)
			if (outcome._tag === "Quarantined") return { kind: "quarantine", reason: outcome.record.reason } as Plan
			const resolution = yield* resolveOwnership(makeOwnershipStore(db), deps.issuer, {
				accountId: source.providerAccountId,
				hints: adapter.value.ownershipHints(outcome.event),
				now: input.now,
			})
			if (resolution._tag === "Pending") return { kind: "pending" } as Plan
			if (resolution._tag === "Quarantine") return { kind: "quarantine", reason: resolution.reason } as Plan
			const active = yield* listActiveSubscriptions(db, source.id, resolution.owners)
			const matches = []
			for (const subscription of active.filter((s) => matchesSubscription(s.filter, outcome.event))) {
				const body = serializeEnvelope({
					id: event.e.id,
					source: `/sources/${source.publicId}`,
					type: outcome.event.eventType,
					...(outcome.event.subject !== undefined ? { subject: outcome.event.subject } : {}),
					time: event.e.occurredAt ?? event.e.receivedAt,
					schemaversion: "1",
					data: project(outcome.event, subscription.projection) as never,
				})

				if (adapter.value.protectDeliveryBody) {
					const protectedBody = yield* deps.payloads.put(new TextEncoder().encode(body), {
						forceFile: true,
						scope: `delivery:${event.e.id}:${subscription.subscriptionVersionId}`,
					})
					if (protectedBody._tag !== "File") return yield* Effect.die("encrypted delivery file required")
					matches.push({ ...subscription, body: null, bodyRef: protectedBody.ref })
				} else matches.push({ ...subscription, body, bodyRef: null })
			}
			return { kind: "owned", resolution, matches } as Plan
		})

		// --- commit (one transaction, work row and event locked) ---
		const maxPendingMs = deps.maxPendingMs ?? 15 * 60_000
		return yield* query("route_commit", () =>
			db.transaction(async (tx): Promise<RouteResult> => {
				const locked = await lockOpenWork(tx, input.workId, "route_event")
				if (!locked) return { _tag: "Stale" }
				const [current] = await tx.select().from(t.events).where(eq(t.events.id, event.e.id)).for("update")
				if (!current || current.routingState !== "pending") {
					await completeWork(tx, input.workId, input.now)
					return { _tag: "Stale" }
				}
				const setState = (routingState: (typeof t.ROUTING_STATES)[number], reason: string | null) =>
					tx.update(t.events).set({ routingState, quarantineReason: reason }).where(eq(t.events.id, current.id))

				if (plan.kind === "quarantine") {
					await setState("quarantined", plan.reason)
					await completeWork(tx, input.workId, input.now)
					return { _tag: "Terminal", state: "quarantined", reason: plan.reason }
				}
				if (plan.kind === "pending") {
					const age = input.now.getTime() - current.receivedAt.getTime()
					await completeWork(tx, input.workId, input.now)
					if (age >= maxPendingMs) {
						await setState("unresolved", "owner_not_resolved_in_time")
						return { _tag: "Terminal", state: "unresolved", reason: "owner_not_resolved_in_time" }
					}
					const delay = Math.min(deps.retryDelayMs ?? Math.min(60_000 * locked.generation, 5 * 60_000), maxPendingMs - age)
					const availableAt = new Date(input.now.getTime() + Math.max(delay, 1_000))
					await scheduleWork(tx, { kind: "route_event", entityId: current.id, generation: locked.generation + 1, availableAt })
					return { _tag: "Rescheduled", availableAt }
				}

				for (const owner of plan.resolution.owners) {
					// oxlint-disable-next-line no-await-in-loop -- sequential writes inside one transaction
					await tx
						.insert(t.eventGrants)
						.values({ eventId: current.id, appId: owner.appId, orgId: current.orgId, environment: current.environment })
						.onConflictDoNothing()
				}
				let created = 0
				for (const subscription of plan.matches) {
					// oxlint-disable-next-line no-await-in-loop -- sequential writes inside one transaction
					const [delivery] = await tx
						.insert(t.deliveries)
						.values({
							eventId: current.id,
							appId: subscription.owner.appId,
							subscriptionId: subscription.subscriptionId,
							subscriptionVersionId: subscription.subscriptionVersionId,
							body: subscription.body,
							bodyRef: subscription.bodyRef,
							dueAt: input.now,
						})
						.onConflictDoNothing({ target: [t.deliveries.eventId, t.deliveries.subscriptionId] })
						.returning({ id: t.deliveries.id })
					if (delivery) {
						created++
						// oxlint-disable-next-line no-await-in-loop -- sequential writes inside one transaction
						await scheduleWork(tx, { kind: "deliver", entityId: delivery.id, generation: 1, availableAt: input.now })
					}
				}
				const state = plan.matches.length > 0 ? "routed" : "ignored"
				await setState(state, state === "ignored" ? "no_matching_subscription" : null)
				await completeWork(tx, input.workId, input.now)
				return { _tag: "Routed", deliveries: created, state }
			}),
		)
	})
