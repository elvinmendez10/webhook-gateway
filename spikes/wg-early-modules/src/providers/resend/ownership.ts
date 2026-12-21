/**
 * WG-016 (AIR-1857): Resend send intents and ownership resolution.
 * Decision record: docs/decisions/0001-resend-email-ownership.md
 * Target home: packages/core (rules) + packages/providers/resend (tag format); the store port is
 * implemented by WG-011's Drizzle repositories (trusted ownership mappings).
 *
 * Rules:
 * - Ownership comes from a gateway-issued correlation token (`gw_ct` tag) or a confirmed email binding.
 * - Caller-chosen tags (app_id, etc.) are never authority. Unknown/foreign tokens and conflicting
 *   bindings quarantine; nothing fans out on ambiguity.
 */
import { Buffer } from "node:buffer"
import { Data, Effect, Option } from "effect"
import type { OwnershipHint } from "./normalize.ts"

export const CORRELATION_TAG = "gw_ct"
export const RESERVED_TAG_PREFIX = "gw_"
const TOKEN_PREFIX = "gwt_"
/** Resend tag rule: ASCII letters, numbers, underscores or dashes; up to 75 tags per email. */
const TAG_TEXT = /^[A-Za-z0-9_-]{1,256}$/
const MAX_TAGS_PER_EMAIL = 75

export type Environment = "development" | "staging" | "production"

export interface SendIntent {
	readonly intentId: string
	readonly appId: string
	readonly environment: Environment
	readonly sourceId: string
	readonly idempotencyKey: string
	/** SHA-256 hex digest of the correlation token. The token itself is never stored. */
	readonly tokenDigest: string
	readonly createdAt: Date
}

export interface EmailBinding {
	readonly sourceId: string
	readonly emailId: string
	readonly intentId: string
	readonly confirmedBy: "correlation_token" | "trusted_send_response"
	readonly boundAt: Date
}

export interface InboundAlias {
	readonly address: string
	readonly sourceId: string
	readonly appId: string
	readonly environment: Environment
}

/** Result of a race-safe insert: the stored row (the existing one on conflict) and whether this call inserted it. */
export interface Inserted<A> {
	readonly row: A
	readonly inserted: boolean
}

/** Persistence port. WG-011 implements it on PostgreSQL with unique constraints that make inserts race-safe. */
export interface OwnershipStore {
	readonly findIntentByIdempotencyKey: (appId: string, idempotencyKey: string) => Effect.Effect<Option.Option<SendIntent>>
	readonly findIntentById: (intentId: string) => Effect.Effect<Option.Option<SendIntent>>
	readonly findIntentByTokenDigest: (tokenDigest: string) => Effect.Effect<Option.Option<SendIntent>>
	/** Unique on (appId, idempotencyKey) and on tokenDigest (INSERT … ON CONFLICT DO NOTHING + read back). */
	readonly insertIntent: (intent: SendIntent) => Effect.Effect<Inserted<SendIntent>>
	readonly findBinding: (sourceId: string, emailId: string) => Effect.Effect<Option.Option<EmailBinding>>
	/** Unique on (sourceId, emailId). */
	readonly insertBinding: (binding: EmailBinding) => Effect.Effect<Inserted<EmailBinding>>
	readonly findAliases: (sourceId: string, addresses: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<InboundAlias>>
}

// ---- Correlation tokens -------------------------------------------------------------------------

const base64Url = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64url")

export interface TokenIssuer {
	/** Deterministic per intent (HMAC of the intent id), so an idempotent retry returns the same token. */
	readonly tokenFor: (intentId: string) => Effect.Effect<string>
	readonly digest: (token: string) => Effect.Effect<string>
}

/** `gatewayKey` is a server secret (≥ 32 random bytes) from the gateway's secret store. */
export const makeTokenIssuer = (gatewayKey: Uint8Array): Effect.Effect<TokenIssuer> =>
	Effect.gen(function* () {
		if (gatewayKey.byteLength < 32) return yield* Effect.die(new Error("gateway correlation key must be at least 32 bytes"))
		const key = yield* Effect.promise(() =>
			crypto.subtle.importKey("raw", gatewayKey as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
		)
		return {
			tokenFor: (intentId) =>
				Effect.promise(async () => `${TOKEN_PREFIX}${base64Url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(intentId)))}`),
			digest: (token) =>
				Effect.promise(async () => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex")),
		}
	})

// ---- Caller tags (optional sending wrapper) ------------------------------------------------------

export class TagPolicyError extends Data.TaggedError("TagPolicyError")<{
	readonly reason: "reserved_tag" | "invalid_tag" | "too_many_tags"
	readonly tagName: string | undefined
}> {}

/** Validates caller tags and appends the server-issued correlation tag. Callers can never set `gw_*`. */
export const buildSendTags = (
	callerTags: ReadonlyArray<{ readonly name: string; readonly value: string }>,
	token: string,
): Effect.Effect<ReadonlyArray<{ readonly name: string; readonly value: string }>, TagPolicyError> =>
	Effect.suspend(() => {
		for (const tag of callerTags) {
			if (tag.name.toLowerCase().startsWith(RESERVED_TAG_PREFIX)) return Effect.fail(new TagPolicyError({ reason: "reserved_tag", tagName: tag.name }))
			if (!TAG_TEXT.test(tag.name) || !TAG_TEXT.test(tag.value)) return Effect.fail(new TagPolicyError({ reason: "invalid_tag", tagName: tag.name }))
		}
		if (callerTags.length + 1 > MAX_TAGS_PER_EMAIL) return Effect.fail(new TagPolicyError({ reason: "too_many_tags", tagName: undefined }))
		return Effect.succeed([...callerTags, { name: CORRELATION_TAG, value: token }])
	})

// ---- Send intents ----------------------------------------------------------------------------------

export interface CreateSendIntentInput {
	/** From the authenticated app credential, never from the request body. */
	readonly appId: string
	readonly environment: Environment
	readonly sourceId: string
	readonly idempotencyKey: string
	readonly now: Date
	readonly newIntentId: () => string
}

export interface SendIntentIssued {
	readonly intentId: string
	readonly token: string
	readonly tag: { readonly name: typeof CORRELATION_TAG; readonly value: string }
	readonly created: boolean
}

export const createSendIntent = (store: OwnershipStore, issuer: TokenIssuer, input: CreateSendIntentInput): Effect.Effect<SendIntentIssued> =>
	Effect.gen(function* () {
		const existing = yield* store.findIntentByIdempotencyKey(input.appId, input.idempotencyKey)
		let intent: SendIntent
		let created = false
		if (Option.isSome(existing)) {
			intent = existing.value
		} else {
			const intentId = input.newIntentId()
			const stored = yield* store.insertIntent({
				intentId,
				appId: input.appId,
				environment: input.environment,
				sourceId: input.sourceId,
				idempotencyKey: input.idempotencyKey,
				tokenDigest: yield* issuer.digest(yield* issuer.tokenFor(intentId)),
				createdAt: input.now,
			})
			intent = stored.row // on a concurrent duplicate, the row that won
			created = stored.inserted
		}
		const token = yield* issuer.tokenFor(intent.intentId)
		return { intentId: intent.intentId, token, tag: { name: CORRELATION_TAG, value: token }, created }
	})

// ---- Trusted binding from the gateway's own send response ------------------------------------------

export type BindOutcome =
	| { readonly _tag: "Bound" }
	| { readonly _tag: "AlreadyBound" }
	| { readonly _tag: "Conflict"; readonly reason: "email_bound_to_other_intent" | "intent_not_owned_by_app" | "unknown_intent" }

/**
 * Only for the trusted sending integration (the gateway made the Resend call and saw the response).
 * Client-reported email ids must NOT come through here; they are confirmed by token-bearing events instead.
 */
export const bindTrustedSendResponse = (
	store: OwnershipStore,
	input: { readonly appId: string; readonly intentId: string; readonly emailId: string; readonly now: Date },
): Effect.Effect<BindOutcome> =>
	Effect.gen(function* () {
		const intent = yield* store.findIntentById(input.intentId)
		if (Option.isNone(intent)) return { _tag: "Conflict", reason: "unknown_intent" } as const
		if (intent.value.appId !== input.appId) return { _tag: "Conflict", reason: "intent_not_owned_by_app" } as const
		return yield* bind(store, intent.value, input.emailId, "trusted_send_response", input.now)
	})

const bind = (store: OwnershipStore, intent: SendIntent, emailId: string, confirmedBy: EmailBinding["confirmedBy"], now: Date): Effect.Effect<BindOutcome> =>
	Effect.gen(function* () {
		const stored = yield* store.insertBinding({ sourceId: intent.sourceId, emailId, intentId: intent.intentId, confirmedBy, boundAt: now })
		if (stored.row.intentId !== intent.intentId) return { _tag: "Conflict", reason: "email_bound_to_other_intent" } as const
		return stored.inserted ? ({ _tag: "Bound" } as const) : ({ _tag: "AlreadyBound" } as const)
	})

// ---- Resolution ---------------------------------------------------------------------------------------

export interface Owner {
	readonly appId: string
	readonly environment: Environment
}

export type Resolution =
	| { readonly _tag: "Owned"; readonly owners: ReadonlyArray<Owner>; readonly via: "correlation_token" | "email_binding" | "inbound_alias" }
	/** Not resolvable yet (e.g. webhook arrived before the binding). WG-022 retries within a bounded window, then quarantines. */
	| { readonly _tag: "Pending"; readonly reason: "awaiting_binding" }
	| {
			readonly _tag: "Quarantine"
			readonly reason:
				| "unknown_correlation_token"
				| "token_source_mismatch"
				| "binding_conflict"
				| "no_ownership_hint"
				| "unapproved_recipient"
				| "requires_explicit_grant"
	  }

export const resolveOwnership = (
	store: OwnershipStore,
	issuer: TokenIssuer,
	input: { readonly sourceId: string; readonly hint: OwnershipHint; readonly now: Date },
): Effect.Effect<Resolution> =>
	Effect.gen(function* () {
		const { hint } = input
		switch (hint.kind) {
			case "outbound_email": {
				const token = hint.tags[CORRELATION_TAG]
				if (token !== undefined) {
					const intent = yield* store.findIntentByTokenDigest(yield* issuer.digest(token))
					if (Option.isNone(intent)) return { _tag: "Quarantine", reason: "unknown_correlation_token" } as const
					if (intent.value.sourceId !== input.sourceId) return { _tag: "Quarantine", reason: "token_source_mismatch" } as const
					if (hint.emailId !== undefined) {
						const outcome = yield* bind(store, intent.value, hint.emailId, "correlation_token", input.now)
						if (outcome._tag === "Conflict") return { _tag: "Quarantine", reason: "binding_conflict" } as const
					}
					return { _tag: "Owned", owners: [ownerOf(intent.value)], via: "correlation_token" } as const
				}
				if (hint.emailId === undefined) return { _tag: "Quarantine", reason: "no_ownership_hint" } as const
				const binding = yield* store.findBinding(input.sourceId, hint.emailId)
				if (Option.isNone(binding)) return { _tag: "Pending", reason: "awaiting_binding" } as const
				const intent = yield* store.findIntentById(binding.value.intentId)
				if (Option.isNone(intent)) return { _tag: "Quarantine", reason: "binding_conflict" } as const
				return { _tag: "Owned", owners: [ownerOf(intent.value)], via: "email_binding" } as const
			}
			case "inbound_email": {
				if (hint.recipients.length === 0) return { _tag: "Quarantine", reason: "no_ownership_hint" } as const
				const aliases = yield* store.findAliases(input.sourceId, hint.recipients)
				const owners = dedupe(aliases.filter((alias) => hint.recipients.includes(alias.address)).map(ownerOf))
				return owners.length > 0
					? ({ _tag: "Owned", owners, via: "inbound_alias" } as const)
					: ({ _tag: "Quarantine", reason: "unapproved_recipient" } as const)
			}
			case "inbox":
			case "resource":
				// Explicit inbox ownership / restricted account grants arrive with WG-011/012. Never broadcast.
				return { _tag: "Quarantine", reason: "requires_explicit_grant" } as const
		}
	})

const ownerOf = (row: { readonly appId: string; readonly environment: Environment }): Owner => ({ appId: row.appId, environment: row.environment })
const dedupe = (owners: ReadonlyArray<Owner>) => [...new Map(owners.map((o) => [`${o.appId}/${o.environment}`, o])).values()]
