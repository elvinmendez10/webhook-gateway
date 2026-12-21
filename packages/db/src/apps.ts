/**
 * WG-016 (AIR-1857): application credentials and send-intent bookkeeping.
 *
 * App keys: `gwk_<12-char public prefix>_<32-char secret>`; only the SHA-256 digest is stored and the
 * plaintext is returned once. Verification looks up the prefix and compares digests in constant time.
 * Every key is bound to one application (and so to one organization + environment).
 */
import { timingSafeEqual } from "node:crypto"
import { and, eq, getTableColumns } from "drizzle-orm"
import { Effect, Option } from "effect"
import type { DatabaseUnavailable, Environment } from "@webhook-gateway/contracts"
import { type DbOrTx, query } from "./client.ts"
import { audit } from "./sources.ts"
import * as t from "./schema.ts"

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const randomBase62 = (length: number) => {
	let out = ""
	while (out.length < length) {
		for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) if (byte < 248 && out.length < length) out += BASE62[byte % 62]
	}
	return out
}
const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex")
const KEY_FORMAT = /^gwk_([A-Za-z0-9]{12})_([A-Za-z0-9]{32})$/

export interface AppPrincipal {
	readonly credentialId: string
	readonly appId: string
	readonly orgId: string
	readonly environment: Environment
}

/** Issues a new key for an application. The returned plaintext is never stored or shown again. */
export const issueAppKey = (db: DbOrTx, input: { readonly appId: string; readonly actor: string }) =>
	Effect.gen(function* () {
		const [app] = yield* query("load_app", () => db.select().from(t.applications).where(eq(t.applications.id, input.appId)))
		if (!app) return yield* query("load_app", () => Promise.reject(new Error("unknown application")))
		const prefix = randomBase62(12)
		const key = `gwk_${prefix}_${randomBase62(32)}`
		const [row] = yield* query("issue_app_key", () =>
			db
				.insert(t.appCredentials)
				.values({ appId: app.id, orgId: app.orgId, environment: app.environment, keyPrefix: prefix, keyDigest: digest(key) })
				.returning({ id: t.appCredentials.id }),
		)
		yield* audit(db, {
			orgId: app.orgId,
			actor: input.actor,
			action: "app_key.issue",
			targetType: "app_credential",
			targetId: row!.id,
			safeMetadata: { appId: app.id, prefix },
		})
		return { credentialId: row!.id, key }
	})

export const verifyAppKey = (db: DbOrTx, presented: string): Effect.Effect<Option.Option<AppPrincipal>, DatabaseUnavailable> =>
	Effect.gen(function* () {
		const match = KEY_FORMAT.exec(presented)
		if (!match) return Option.none()
		const [row] = yield* query("verify_app_key", () =>
			db
				.select(getTableColumns(t.appCredentials))
				.from(t.appCredentials)
				.innerJoin(t.applications, and(eq(t.applications.id, t.appCredentials.appId), eq(t.applications.status, "active")))
				.where(and(eq(t.appCredentials.keyPrefix, match[1]!), eq(t.appCredentials.status, "active"))),
		)
		if (!row) return Option.none()
		const expected = Buffer.from(row.keyDigest, "hex")
		const given = Buffer.from(digest(presented), "hex")
		if (expected.length !== given.length || !timingSafeEqual(expected, given)) return Option.none()
		yield* query("touch_app_key", () => db.update(t.appCredentials).set({ lastUsedAt: new Date() }).where(eq(t.appCredentials.id, row.id)))
		return Option.some({ credentialId: row.id, appId: row.appId, orgId: row.orgId, environment: row.environment as Environment })
	})

export const revokeAppKey = (db: DbOrTx, input: { readonly credentialId: string; readonly actor: string }) =>
	Effect.gen(function* () {
		const rows = yield* query("revoke_app_key", () =>
			db
				.update(t.appCredentials)
				.set({ status: "revoked", revokedAt: new Date() })
				.where(and(eq(t.appCredentials.id, input.credentialId), eq(t.appCredentials.status, "active")))
				.returning({ orgId: t.appCredentials.orgId }),
		)
		yield* audit(db, {
			orgId: rows[0]?.orgId ?? null,
			actor: input.actor,
			action: "app_key.revoke",
			targetType: "app_credential",
			targetId: input.credentialId,
		})
		return rows.length === 1
	})

export type AccountLookup =
	| { readonly _tag: "Found"; readonly accountId: string; readonly apiKeyRef: string | null }
	| { readonly _tag: "NotFound" }
	| { readonly _tag: "Ambiguous" }

/** The provider account an app may send through: same organization AND environment as the app. */
export const findAccountForApp = (
	db: DbOrTx,
	input: { readonly principal: AppPrincipal; readonly provider: string; readonly accountRef?: string | undefined },
) =>
	query("find_app_account", async (): Promise<AccountLookup> => {
		const rows = await db
			.select({ id: t.providerAccounts.id, ref: t.providerAccounts.externalAccountRef, apiKeyRef: t.providerAccounts.apiKeyRef })
			.from(t.providerAccounts)
			.where(
				and(
					eq(t.providerAccounts.orgId, input.principal.orgId),
					eq(t.providerAccounts.environment, input.principal.environment),
					eq(t.providerAccounts.provider, input.provider),
				),
			)
		const candidates = input.accountRef ? rows.filter((r) => r.ref === input.accountRef) : rows
		if (candidates.length === 0) return { _tag: "NotFound" }
		if (candidates.length > 1) return { _tag: "Ambiguous" }
		return { _tag: "Found", accountId: candidates[0]!.id, apiKeyRef: candidates[0]!.apiKeyRef }
	})

export const setAccountApiKeyRef = (
	db: DbOrTx,
	input: { readonly accountId: string; readonly apiKeyRef: string; readonly actor: string },
) =>
	Effect.gen(function* () {
		const rows = yield* query("set_api_key_ref", () =>
			db
				.update(t.providerAccounts)
				.set({ apiKeyRef: input.apiKeyRef })
				.where(eq(t.providerAccounts.id, input.accountId))
				.returning({ orgId: t.providerAccounts.orgId }),
		)
		yield* audit(db, {
			orgId: rows[0]?.orgId ?? null,
			actor: input.actor,
			action: "provider_account.api_key_ref",
			targetType: "provider_account",
			targetId: input.accountId,
			safeMetadata: { apiKeyRef: input.apiKeyRef },
		})
	})

export type SendIntentState = (typeof t.SEND_INTENT_STATES)[number]

export const loadIntent = (db: DbOrTx, intentId: string) =>
	query("load_intent", async () => {
		const [row] = await db
			.select({ state: t.sendIntents.state, providerEmailId: t.sendIntents.providerEmailId, createdAt: t.sendIntents.createdAt })
			.from(t.sendIntents)
			.where(eq(t.sendIntents.id, intentId))
		return Option.fromNullishOr(
			row ? { state: row.state as SendIntentState, providerEmailId: row.providerEmailId, createdAt: row.createdAt } : undefined,
		)
	})

export const setIntentState = (
	db: DbOrTx,
	input: { readonly intentId: string; readonly state: SendIntentState; readonly providerEmailId?: string },
) =>
	query("set_intent_state", async () => {
		await db
			.update(t.sendIntents)
			.set({ state: input.state, ...(input.providerEmailId !== undefined ? { providerEmailId: input.providerEmailId } : {}) })
			.where(eq(t.sendIntents.id, input.intentId))
	})
