/**
 * WG-008 (AIR-1842): sources and provider accounts.
 *
 * - A source is one external webhook configuration + secret, addressed by a random public id.
 * - The provider is bound by the source configuration (via its provider account), never by the payload.
 * - Secrets are never stored here: `secret_ref` points into the SecretStore. Rotation = add the new value
 *   to the ref (overlap), later remove the old one; emergency revocation = repoint the ref or disable.
 * - Every administrative change writes an audit_log row (safe metadata only).
 */
import { and, eq } from "drizzle-orm"
import { Effect, Layer, Option } from "effect"
import type {
	DatabaseUnavailable,
	Environment,
	ProviderAccountId,
	ProviderName,
	SourceId,
	SourcePublicId,
	SourceRecord,
} from "@webhook-gateway/contracts"
import { SourceRepository } from "@webhook-gateway/core"
import { Database, type DbOrTx, query } from "./client.ts"
import * as t from "./schema.ts"

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

/** 24 random base62 chars (~143 bits), rejection-sampled to avoid modulo bias. */
export const newSourcePublicId = (): SourcePublicId => {
	let out = ""
	while (out.length < 24) {
		for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
			if (byte < 248 && out.length < 24) out += BASE62[byte % 62]
		}
	}
	return `src_${out}` as SourcePublicId
}

export type SourceStatus = (typeof t.SOURCE_STATUSES)[number]

const toRecord = (row: {
	id: string
	publicId: string
	provider: string
	providerAccountId: string
	orgId: string
	environment: string
	secretRef: string
	status: string
}): SourceRecord => ({
	id: row.id as SourceId,
	publicId: row.publicId as SourcePublicId,
	provider: row.provider as ProviderName,
	providerAccountId: row.providerAccountId as ProviderAccountId,
	orgId: row.orgId,
	environment: row.environment as Environment,
	secretRef: row.secretRef,
	status: row.status as SourceStatus,
})

const sourceColumns = {
	id: t.sources.id,
	publicId: t.sources.publicId,
	provider: t.providerAccounts.provider,
	providerAccountId: t.sources.providerAccountId,
	orgId: t.sources.orgId,
	environment: t.sources.environment,
	secretRef: t.sources.secretRef,
	status: t.sources.status,
}

export const findSourceByPublicId = (db: DbOrTx, publicId: string): Effect.Effect<Option.Option<SourceRecord>, DatabaseUnavailable> =>
	query("find_source", async () => {
		const [row] = await db
			.select(sourceColumns)
			.from(t.sources)
			.innerJoin(t.providerAccounts, eq(t.sources.providerAccountId, t.providerAccounts.id))
			.where(eq(t.sources.publicId, publicId))
			.limit(1)
		return Option.fromNullishOr(row ? toRecord(row) : undefined)
	})

export const sourceRepositoryLayer = Layer.effect(
	SourceRepository,
	Effect.gen(function* () {
		const { db } = yield* Database
		return { findByPublicId: (publicId) => findSourceByPublicId(db, publicId) }
	}),
)

// ---- Administration (CLI / management API) ----------------------------------------------------------

export const audit = (
	db: DbOrTx,
	entry: {
		orgId: string | null
		actor: string
		action: string
		targetType: string
		targetId: string | null
		safeMetadata?: Record<string, unknown>
	},
) =>
	query("audit", async () => {
		await db.insert(t.auditLog).values({ ...entry, safeMetadata: entry.safeMetadata ?? {} })
	})

export const ensureOrganization = (db: DbOrTx, name: string) =>
	query("ensure_organization", async () => {
		const [existing] = await db.select({ id: t.organizations.id }).from(t.organizations).where(eq(t.organizations.name, name)).limit(1)
		if (existing) return existing.id
		const [created] = await db.insert(t.organizations).values({ name }).returning({ id: t.organizations.id })
		return created!.id
	})

export const ensureApplication = (db: DbOrTx, input: { orgId: string; environment: Environment; slug: string }) =>
	query("ensure_application", async () => {
		await db
			.insert(t.applications)
			.values(input)
			.onConflictDoNothing({ target: [t.applications.orgId, t.applications.environment, t.applications.slug] })
		const [row] = await db
			.select({ id: t.applications.id })
			.from(t.applications)
			.where(
				and(eq(t.applications.orgId, input.orgId), eq(t.applications.environment, input.environment), eq(t.applications.slug, input.slug)),
			)
		return row!.id
	})

export const ensureProviderAccount = (
	db: DbOrTx,
	input: { orgId: string; environment: Environment; provider: string; externalAccountRef: string },
) =>
	query("ensure_provider_account", async () => {
		await db
			.insert(t.providerAccounts)
			.values(input)
			.onConflictDoNothing({
				target: [
					t.providerAccounts.orgId,
					t.providerAccounts.environment,
					t.providerAccounts.provider,
					t.providerAccounts.externalAccountRef,
				],
			})
		const [row] = await db
			.select({ id: t.providerAccounts.id })
			.from(t.providerAccounts)
			.where(
				and(
					eq(t.providerAccounts.orgId, input.orgId),
					eq(t.providerAccounts.environment, input.environment),
					eq(t.providerAccounts.provider, input.provider),
					eq(t.providerAccounts.externalAccountRef, input.externalAccountRef),
				),
			)
		return row!.id
	})

export const createSource = (
	db: DbOrTx,
	input: { providerAccountId: string; secretRef: string; upstreamEndpointId?: string; enabledTypes?: string[]; actor: string },
): Effect.Effect<SourceRecord, DatabaseUnavailable> =>
	Effect.gen(function* () {
		const account = yield* query("load_account", () =>
			db.select().from(t.providerAccounts).where(eq(t.providerAccounts.id, input.providerAccountId)).limit(1),
		)
		const [acct] = account
		if (!acct) return yield* query("load_account", () => Promise.reject(new Error("unknown provider account")))
		const publicId = newSourcePublicId()
		const [row] = yield* query("create_source", () =>
			db
				.insert(t.sources)
				.values({
					providerAccountId: acct.id,
					orgId: acct.orgId,
					environment: acct.environment,
					publicId,
					secretRef: input.secretRef,
					upstreamEndpointId: input.upstreamEndpointId ?? null,
					enabledTypes: input.enabledTypes ?? null,
				})
				.returning({ id: t.sources.id }),
		)
		yield* audit(db, {
			orgId: acct.orgId,
			actor: input.actor,
			action: "source.create",
			targetType: "source",
			targetId: row!.id,
			safeMetadata: { provider: acct.provider, environment: acct.environment },
		})
		return toRecord({
			id: row!.id,
			publicId,
			provider: acct.provider,
			providerAccountId: acct.id,
			orgId: acct.orgId,
			environment: acct.environment,
			secretRef: input.secretRef,
			status: "active",
		})
	})

export const setSourceStatus = (db: DbOrTx, input: { sourceId: string; status: SourceStatus; actor: string; reason?: string }) =>
	Effect.gen(function* () {
		const rows = yield* query("set_source_status", () =>
			db.update(t.sources).set({ status: input.status }).where(eq(t.sources.id, input.sourceId)).returning({ orgId: t.sources.orgId }),
		)
		yield* audit(db, {
			orgId: rows[0]?.orgId ?? null,
			actor: input.actor,
			action: `source.status.${input.status}`,
			targetType: "source",
			targetId: input.sourceId,
			safeMetadata: { reason: input.reason ?? null },
		})
		return rows.length === 1
	})

/** Points the source at another SecretStore reference (rotation cut-over or emergency revocation). */
export const changeSourceSecretRef = (db: DbOrTx, input: { sourceId: string; secretRef: string; actor: string; emergency?: boolean }) =>
	Effect.gen(function* () {
		const rows = yield* query("change_source_secret_ref", () =>
			db
				.update(t.sources)
				.set({ secretRef: input.secretRef })
				.where(eq(t.sources.id, input.sourceId))
				.returning({ orgId: t.sources.orgId }),
		)
		yield* audit(db, {
			orgId: rows[0]?.orgId ?? null,
			actor: input.actor,
			action: input.emergency ? "source.secret.revoke" : "source.secret.rotate",
			targetType: "source",
			targetId: input.sourceId,
			safeMetadata: { secretRef: input.secretRef },
		})
		return rows.length === 1
	})
