/**
 * WG-012 (AIR-1846): immutable subscriptions and approved destinations.
 *
 * - A subscription is the mutable shell (enabled/paused, active revision); each configuration change
 *   creates a new immutable `subscription_versions` revision. Deliveries pin the revision they were
 *   created with, so queued work keeps its original endpoint and payload policy.
 * - URLs must be HTTPS on the destination's approved host; filters are schema-validated (core/filters).
 * - Only enabled subscriptions of AUTHORIZED owners are listed; filters run afterwards and only narrow.
 * - New subscriptions apply to future events only (no implicit backfill).
 */
import { and, eq, inArray, max } from "drizzle-orm"
import { Data, Effect, Layer } from "effect"
import type { DatabaseUnavailable, Environment, SourceId } from "@webhook-gateway/contracts"
import {
	type ActiveSubscription,
	decodeSubscriptionFilter,
	type Owner,
	type SubscriptionFilter,
	SubscriptionRepository,
} from "@webhook-gateway/core"
import { Database, type Db, type DbOrTx, query } from "./client.ts"
import { audit } from "./sources.ts"
import * as t from "./schema.ts"

export class SubscriptionConfigError extends Data.TaggedError("SubscriptionConfigError")<{
	readonly reason: "invalid_url" | "host_not_approved" | "destination_disabled" | "invalid_filter" | "unknown_subscription"
}> {}

const validateTarget = (db: DbOrTx, input: { appId: string; destinationId: string; url: string; filter: unknown }) =>
	Effect.gen(function* () {
		let url: URL
		try {
			url = new URL(input.url)
		} catch {
			return yield* new SubscriptionConfigError({ reason: "invalid_url" })
		}
		if (url.protocol !== "https:" || url.username || url.password) return yield* new SubscriptionConfigError({ reason: "invalid_url" })
		const [destination] = yield* query("load_destination", () =>
			db
				.select()
				.from(t.destinations)
				.where(and(eq(t.destinations.id, input.destinationId), eq(t.destinations.appId, input.appId))),
		)
		if (!destination || destination.approvedHost !== url.hostname.toLowerCase())
			return yield* new SubscriptionConfigError({ reason: "host_not_approved" })
		if (!destination.enabled) return yield* new SubscriptionConfigError({ reason: "destination_disabled" })
		const filter = decodeSubscriptionFilter(input.filter)
		if (filter._tag === "Failure") return yield* new SubscriptionConfigError({ reason: "invalid_filter" })
		return filter.success
	})

export const createDestination = (db: DbOrTx, input: { appId: string; approvedHost: string; actor: string }) =>
	Effect.gen(function* () {
		const [app] = yield* query("load_app", () => db.select().from(t.applications).where(eq(t.applications.id, input.appId)))
		if (!app) return yield* query("load_app", () => Promise.reject(new Error("unknown application")))
		const [row] = yield* query("create_destination", () =>
			db
				.insert(t.destinations)
				.values({ orgId: app.orgId, environment: app.environment, appId: app.id, approvedHost: input.approvedHost.trim().toLowerCase() })
				.returning({ id: t.destinations.id }),
		)
		yield* audit(db, {
			orgId: app.orgId,
			actor: input.actor,
			action: "destination.approve",
			targetType: "destination",
			targetId: row!.id,
			safeMetadata: { host: input.approvedHost },
		})
		return row!.id
	})

export interface SubscriptionInput {
	readonly appId: string
	readonly sourceId: string
	readonly destinationId: string
	readonly url: string
	readonly secretRef: string
	readonly filter: SubscriptionFilter
	readonly projection?: string
	readonly actor: string
}

export const createSubscription = (
	db: DbOrTx,
	input: SubscriptionInput,
): Effect.Effect<{ subscriptionId: string; versionId: string }, SubscriptionConfigError | DatabaseUnavailable> =>
	Effect.gen(function* () {
		const filter = yield* validateTarget(db, input)
		return yield* query("create_subscription", () =>
			db.transaction(async (tx) => {
				const [app] = await tx.select().from(t.applications).where(eq(t.applications.id, input.appId))
				const [subscription] = await tx
					.insert(t.subscriptions)
					.values({ appId: input.appId, orgId: app!.orgId, environment: app!.environment, sourceId: input.sourceId })
					.returning({ id: t.subscriptions.id })
				const [version] = await tx
					.insert(t.subscriptionVersions)
					.values({
						subscriptionId: subscription!.id,
						appId: input.appId,
						revision: 1,
						destinationId: input.destinationId,
						url: input.url,
						filterJson: filter,
						projection: input.projection ?? "standard",
						secretRef: input.secretRef,
					})
					.returning({ id: t.subscriptionVersions.id })
				await tx.update(t.subscriptions).set({ activeVersionId: version!.id }).where(eq(t.subscriptions.id, subscription!.id))
				await tx.insert(t.auditLog).values({
					orgId: app!.orgId,
					actor: input.actor,
					action: "subscription.create",
					targetType: "subscription",
					targetId: subscription!.id,
					safeMetadata: { revision: 1 },
				})
				return { subscriptionId: subscription!.id, versionId: version!.id }
			}),
		)
	})

/** Any change creates a new immutable revision and switches the active pointer; old revisions are kept. */
export const reviseSubscription = (
	db: Db,
	input: {
		subscriptionId: string
		destinationId: string
		url: string
		secretRef: string
		filter: SubscriptionFilter
		projection?: string
		actor: string
	},
): Effect.Effect<{ versionId: string; revision: number }, SubscriptionConfigError | DatabaseUnavailable> =>
	Effect.gen(function* () {
		const [subscription] = yield* query("load_subscription", () =>
			db.select().from(t.subscriptions).where(eq(t.subscriptions.id, input.subscriptionId)),
		)
		if (!subscription) return yield* new SubscriptionConfigError({ reason: "unknown_subscription" })
		const filter = yield* validateTarget(db, { ...input, appId: subscription.appId })
		return yield* query("revise_subscription", () =>
			db.transaction(async (tx) => {
				const [latest] = await tx
					.select({ revision: max(t.subscriptionVersions.revision) })
					.from(t.subscriptionVersions)
					.where(eq(t.subscriptionVersions.subscriptionId, subscription.id))
				const revision = (latest?.revision ?? 0) + 1
				const [version] = await tx
					.insert(t.subscriptionVersions)
					.values({
						subscriptionId: subscription.id,
						appId: subscription.appId,
						revision,
						destinationId: input.destinationId,
						url: input.url,
						filterJson: filter,
						projection: input.projection ?? "standard",
						secretRef: input.secretRef,
					})
					.returning({ id: t.subscriptionVersions.id })
				await tx.update(t.subscriptions).set({ activeVersionId: version!.id }).where(eq(t.subscriptions.id, subscription.id))
				await tx.insert(t.auditLog).values({
					orgId: subscription.orgId,
					actor: input.actor,
					action: "subscription.revise",
					targetType: "subscription",
					targetId: subscription.id,
					safeMetadata: { revision },
				})
				return { versionId: version!.id, revision }
			}),
		)
	})

/** Pause/resume never changes the configuration revision. */
export const setSubscriptionEnabled = (db: DbOrTx, input: { subscriptionId: string; enabled: boolean; actor: string }) =>
	Effect.gen(function* () {
		const rows = yield* query("set_subscription_enabled", () =>
			db
				.update(t.subscriptions)
				.set({ enabled: input.enabled })
				.where(eq(t.subscriptions.id, input.subscriptionId))
				.returning({ orgId: t.subscriptions.orgId }),
		)
		yield* audit(db, {
			orgId: rows[0]?.orgId ?? null,
			actor: input.actor,
			action: input.enabled ? "subscription.resume" : "subscription.pause",
			targetType: "subscription",
			targetId: input.subscriptionId,
		})
		return rows.length === 1
	})

export const listActiveSubscriptions = (
	db: DbOrTx,
	sourceId: SourceId,
	owners: ReadonlyArray<Owner>,
): Effect.Effect<ReadonlyArray<ActiveSubscription>, DatabaseUnavailable> =>
	query("list_active_subscriptions", async () => {
		if (owners.length === 0) return []
		const rows = await db
			.select({
				subscriptionId: t.subscriptions.id,
				appId: t.subscriptions.appId,
				environment: t.subscriptions.environment,
				versionId: t.subscriptionVersions.id,
				revision: t.subscriptionVersions.revision,
				destinationId: t.subscriptionVersions.destinationId,
				url: t.subscriptionVersions.url,
				secretRef: t.subscriptionVersions.secretRef,
				projection: t.subscriptionVersions.projection,
				filter: t.subscriptionVersions.filterJson,
			})
			.from(t.subscriptions)
			.innerJoin(t.applications, and(eq(t.applications.id, t.subscriptions.appId), eq(t.applications.status, "active")))
			.innerJoin(t.subscriptionVersions, eq(t.subscriptions.activeVersionId, t.subscriptionVersions.id))
			.where(
				and(
					eq(t.subscriptions.sourceId, sourceId),
					eq(t.subscriptions.enabled, true),
					inArray(
						t.subscriptions.appId,
						owners.map((o) => o.appId),
					),
				),
			)
		const out: ActiveSubscription[] = []
		for (const row of rows) {
			const owner = owners.find((o) => o.appId === row.appId && o.environment === row.environment)
			const filter = decodeSubscriptionFilter(row.filter)
			if (!owner || filter._tag === "Failure") continue // never widen on unexpected data
			out.push({
				subscriptionId: row.subscriptionId,
				subscriptionVersionId: row.versionId,
				revision: row.revision,
				owner: { appId: owner.appId, environment: owner.environment as Environment },
				destinationId: row.destinationId,
				url: row.url,
				secretRef: row.secretRef,
				projection: row.projection,
				filter: filter.success,
			})
		}
		return out
	})

export const subscriptionRepositoryLayer = Layer.effect(
	SubscriptionRepository,
	Effect.gen(function* () {
		const { db } = yield* Database
		return { listActive: (sourceId, owners) => listActiveSubscriptions(db, sourceId, owners) }
	}),
)
