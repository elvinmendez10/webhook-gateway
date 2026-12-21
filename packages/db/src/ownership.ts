/**
 * WG-011 (AIR-1844): trusted ownership mappings on PostgreSQL (core OwnershipStore).
 *
 * Account-scoped registry: send intents, resource bindings (email, inbox, domain, agent, conversation, …)
 * and approved inbound aliases. Unique constraints make every insert race-safe; the database rejects any
 * mapping whose app and account belong to different organizations or environments.
 *
 * Bindings are written only by trusted paths: token-bearing events, the gateway's own send integration,
 * or operator grants (audited). Clients never claim arbitrary provider ids.
 */
import { and, eq, inArray } from "drizzle-orm"
import { Effect, Layer, Option } from "effect"
import type { Environment } from "@webhook-gateway/contracts"
import { type InboundAlias, OwnershipRepository, type OwnershipStore, type ResourceBinding, type SendIntent } from "@webhook-gateway/core"
import { Database, type DbOrTx, query } from "./client.ts"
import { audit } from "./sources.ts"
import * as t from "./schema.ts"

type IntentRow = typeof t.sendIntents.$inferSelect
type BindingRow = typeof t.resourceOwnership.$inferSelect

const toIntent = (row: IntentRow): SendIntent => ({
	intentId: row.id,
	appId: row.appId,
	environment: row.environment as Environment,
	accountId: row.providerAccountId,
	idempotencyKey: row.requestKey,
	tokenDigest: row.correlationTokenDigest,
	createdAt: row.createdAt,
})

const toBinding = (row: BindingRow): ResourceBinding => ({
	accountId: row.providerAccountId,
	resourceKind: row.resourceKind,
	externalId: row.externalResourceId,
	appId: row.appId,
	environment: row.environment as Environment,
	intentId: row.sendIntentId ?? undefined,
	confirmedBy: row.confirmedBy as ResourceBinding["confirmedBy"],
	boundAt: row.boundAt,
})

const appScope = async (db: DbOrTx, appId: string) => {
	const [app] = await db
		.select({ orgId: t.applications.orgId, environment: t.applications.environment })
		.from(t.applications)
		.where(eq(t.applications.id, appId))
	if (!app) throw new Error("unknown application")
	return app
}

const intentBy = async (db: DbOrTx, where: ReturnType<typeof eq>) => {
	const [row] = await db.select().from(t.sendIntents).where(where).limit(1)
	return Option.fromNullishOr(row ? toIntent(row) : undefined)
}

export const makeOwnershipStore = (db: DbOrTx): OwnershipStore => ({
	findIntentByIdempotencyKey: (appId, key) =>
		query("find_intent", async () => {
			const [row] = await db
				.select()
				.from(t.sendIntents)
				.where(and(eq(t.sendIntents.appId, appId), eq(t.sendIntents.requestKey, key)))
				.limit(1)
			return Option.fromNullishOr(row ? toIntent(row) : undefined)
		}),
	findIntentById: (id) => query("find_intent", () => intentBy(db, eq(t.sendIntents.id, id))),
	findIntentByTokenDigest: (digest) => query("find_intent", () => intentBy(db, eq(t.sendIntents.correlationTokenDigest, digest))),
	insertIntent: (intent) =>
		query("insert_intent", async () => {
			const app = await appScope(db, intent.appId)
			const inserted = await db
				.insert(t.sendIntents)
				.values({
					id: intent.intentId,
					appId: intent.appId,
					orgId: app.orgId,
					environment: app.environment,
					providerAccountId: intent.accountId,
					requestKey: intent.idempotencyKey,
					correlationTokenDigest: intent.tokenDigest,
					createdAt: intent.createdAt,
				})
				.onConflictDoNothing()
				.returning()
			if (inserted[0]) return { row: toIntent(inserted[0]), inserted: true }
			const existing = await intentBy(db, and(eq(t.sendIntents.appId, intent.appId), eq(t.sendIntents.requestKey, intent.idempotencyKey))!)
			if (Option.isSome(existing)) return { row: existing.value, inserted: false }
			const byDigest = await intentBy(db, eq(t.sendIntents.correlationTokenDigest, intent.tokenDigest))
			if (Option.isSome(byDigest)) return { row: byDigest.value, inserted: false }
			throw new Error("intent insert conflicted without a matching row")
		}),
	findBinding: (accountId, kind, externalId) =>
		query("find_binding", async () => {
			const [row] = await db
				.select()
				.from(t.resourceOwnership)
				.where(
					and(
						eq(t.resourceOwnership.providerAccountId, accountId),
						eq(t.resourceOwnership.resourceKind, kind),
						eq(t.resourceOwnership.externalResourceId, externalId),
					),
				)
				.limit(1)
			return Option.fromNullishOr(row ? toBinding(row) : undefined)
		}),
	insertBinding: (binding) =>
		query("insert_binding", async () => {
			const app = await appScope(db, binding.appId)
			const inserted = await db
				.insert(t.resourceOwnership)
				.values({
					providerAccountId: binding.accountId,
					orgId: app.orgId,
					environment: app.environment,
					resourceKind: binding.resourceKind,
					externalResourceId: binding.externalId,
					appId: binding.appId,
					sendIntentId: binding.intentId ?? null,
					confirmedBy: binding.confirmedBy,
					boundAt: binding.boundAt,
				})
				.onConflictDoNothing()
				.returning()
			if (inserted[0]) return { row: toBinding(inserted[0]), inserted: true }
			const [existing] = await db
				.select()
				.from(t.resourceOwnership)
				.where(
					and(
						eq(t.resourceOwnership.providerAccountId, binding.accountId),
						eq(t.resourceOwnership.resourceKind, binding.resourceKind),
						eq(t.resourceOwnership.externalResourceId, binding.externalId),
					),
				)
			if (!existing) throw new Error("binding insert conflicted without a matching row")
			return { row: toBinding(existing), inserted: false }
		}),
	findAliases: (accountId, addresses) =>
		query("find_aliases", async (): Promise<ReadonlyArray<InboundAlias>> => {
			if (addresses.length === 0) return []
			const rows = await db
				.select({
					address: t.inboundAliases.address,
					accountId: t.inboundAliases.providerAccountId,
					appId: t.inboundAliases.appId,
					environment: t.inboundAliases.environment,
				})
				.from(t.inboundAliases)
				.where(and(eq(t.inboundAliases.providerAccountId, accountId), inArray(t.inboundAliases.address, [...addresses])))
			return rows.map((row) => ({
				address: row.address,
				accountId: row.accountId,
				appId: row.appId,
				environment: row.environment as Environment,
			}))
		}),
})

export const ownershipRepositoryLayer = Layer.effect(
	OwnershipRepository,
	Effect.gen(function* () {
		const { db } = yield* Database
		return makeOwnershipStore(db)
	}),
)

// ---- Operator administration (audited) ---------------------------------------------------------------

/** Explicit per-resource grant (shared/account-level resources). Fails at DB level across tenants. */
export const grantResource = (
	db: DbOrTx,
	input: { accountId: string; appId: string; resourceKind: string; externalId: string; actor: string },
) =>
	Effect.gen(function* () {
		const app = yield* query("grant_scope", () => appScope(db, input.appId))
		const result = yield* makeOwnershipStore(db).insertBinding({
			accountId: input.accountId,
			resourceKind: input.resourceKind,
			externalId: input.externalId,
			appId: input.appId,
			environment: app.environment as Environment,
			intentId: undefined,
			confirmedBy: "operator_grant",
			boundAt: new Date(),
		})
		yield* audit(db, {
			orgId: app.orgId,
			actor: input.actor,
			action: "ownership.grant",
			targetType: input.resourceKind,
			targetId: input.externalId,
			safeMetadata: { appId: input.appId, inserted: result.inserted },
		})
		return result
	})

export const addInboundAlias = (db: DbOrTx, input: { accountId: string; appId: string; address: string; actor: string }) =>
	Effect.gen(function* () {
		const app = yield* query("alias_scope", () => appScope(db, input.appId))
		yield* query("add_alias", () =>
			db
				.insert(t.inboundAliases)
				.values({
					providerAccountId: input.accountId,
					orgId: app.orgId,
					environment: app.environment,
					appId: input.appId,
					address: input.address.trim().toLowerCase(),
				})
				.onConflictDoNothing(),
		)
		yield* audit(db, {
			orgId: app.orgId,
			actor: input.actor,
			action: "ownership.alias",
			targetType: "inbound_alias",
			targetId: input.address.trim().toLowerCase(),
			safeMetadata: { appId: input.appId },
		})
	})
