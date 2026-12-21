/**
 * WG-016 (AIR-1857) + WG-011 rules: send intents, correlation tokens and ownership resolution.
 * Decision record: docs/decisions/0001-resend-email-ownership.md
 *
 * Provider-agnostic: works on contract OwnershipHints. Provider adapters turn their payloads into hints
 * (e.g. Resend's gw_ct tag becomes a correlation_token hint).
 *
 * Rules:
 * - Ownership comes from a gateway-issued correlation token or a confirmed resource binding, or (inbound)
 *   approved recipient aliases. Arbitrary tags, app ids or filters are never authority.
 * - Unknown/foreign tokens and conflicting bindings quarantine; nothing fans out on ambiguity.
 */
import { Buffer } from "node:buffer"
import { Effect, Option } from "effect"
import type { DatabaseUnavailable, Environment, OwnershipHint } from "@webhook-gateway/contracts"

const TOKEN_PREFIX = "gwt_"

export interface SendIntent {
	readonly intentId: string
	readonly appId: string
	readonly environment: Environment
	readonly accountId: string
	readonly idempotencyKey: string
	/** SHA-256 hex digest of the correlation token. The token itself is never stored. */
	readonly tokenDigest: string
	readonly createdAt: Date
}

/** Trusted mapping from a provider resource to its owner (WG-007 resource_ownership). */
export interface ResourceBinding {
	readonly accountId: string
	readonly resourceKind: string
	readonly externalId: string
	readonly appId: string
	readonly environment: Environment
	/** Set when the binding came from a send intent. */
	readonly intentId: string | undefined
	readonly confirmedBy: "correlation_token" | "trusted_send_response" | "operator_grant"
	readonly boundAt: Date
}

export interface InboundAlias {
	readonly address: string
	readonly accountId: string
	readonly appId: string
	readonly environment: Environment
}

/** Result of a race-safe insert: the stored row (the existing one on conflict) and whether this call inserted it. */
export interface Inserted<A> {
	readonly row: A
	readonly inserted: boolean
}

/**
 * Persistence port for trusted ownership mappings. WG-007/011 implement it on PostgreSQL with unique
 * constraints: (appId, idempotencyKey), tokenDigest, (accountId, resourceKind, externalId).
 */
export interface OwnershipStore {
	readonly findIntentByIdempotencyKey: (
		appId: string,
		idempotencyKey: string,
	) => Effect.Effect<Option.Option<SendIntent>, DatabaseUnavailable>
	readonly findIntentById: (intentId: string) => Effect.Effect<Option.Option<SendIntent>, DatabaseUnavailable>
	readonly findIntentByTokenDigest: (tokenDigest: string) => Effect.Effect<Option.Option<SendIntent>, DatabaseUnavailable>
	readonly insertIntent: (intent: SendIntent) => Effect.Effect<Inserted<SendIntent>, DatabaseUnavailable>
	readonly findBinding: (
		accountId: string,
		resourceKind: string,
		externalId: string,
	) => Effect.Effect<Option.Option<ResourceBinding>, DatabaseUnavailable>
	readonly insertBinding: (binding: ResourceBinding) => Effect.Effect<Inserted<ResourceBinding>, DatabaseUnavailable>
	readonly findAliases: (
		accountId: string,
		addresses: ReadonlyArray<string>,
	) => Effect.Effect<ReadonlyArray<InboundAlias>, DatabaseUnavailable>
}

// ---- Correlation tokens -------------------------------------------------------------------------

export interface TokenIssuer {
	/** Deterministic per intent (HMAC of the intent id), so an idempotent retry returns the same token. */
	readonly tokenFor: (intentId: string) => Effect.Effect<string>
	readonly digest: (token: string) => Effect.Effect<string>
}

/** `gatewayKey` is a server secret (≥ 32 random bytes) from the SecretStore. */
export const makeTokenIssuer = (gatewayKey: Uint8Array): Effect.Effect<TokenIssuer> =>
	Effect.gen(function* () {
		if (gatewayKey.byteLength < 32) return yield* Effect.die(new Error("gateway correlation key must be at least 32 bytes"))
		const key = yield* Effect.promise(() =>
			crypto.subtle.importKey("raw", gatewayKey as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
		)
		return {
			tokenFor: (intentId) =>
				Effect.promise(
					async () =>
						`${TOKEN_PREFIX}${Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(intentId))).toString("base64url")}`,
				),
			digest: (token) =>
				Effect.promise(async () => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex")),
		}
	})

// ---- Send intents ---------------------------------------------------------------------------------

export interface CreateSendIntentInput {
	/** From the authenticated app credential, never from the request body. */
	readonly appId: string
	readonly environment: Environment
	readonly accountId: string
	readonly idempotencyKey: string
	readonly now: Date
	readonly newIntentId: () => string
}

export interface SendIntentIssued {
	readonly intentId: string
	readonly token: string
	readonly created: boolean
}

export const createSendIntent = (
	repo: OwnershipStore,
	issuer: TokenIssuer,
	input: CreateSendIntentInput,
): Effect.Effect<SendIntentIssued, DatabaseUnavailable> =>
	Effect.gen(function* () {
		const existing = yield* repo.findIntentByIdempotencyKey(input.appId, input.idempotencyKey)
		let intent: SendIntent
		let created = false
		if (Option.isSome(existing)) {
			intent = existing.value
		} else {
			const intentId = input.newIntentId()
			const stored = yield* repo.insertIntent({
				intentId,
				appId: input.appId,
				environment: input.environment,
				accountId: input.accountId,
				idempotencyKey: input.idempotencyKey,
				tokenDigest: yield* issuer.digest(yield* issuer.tokenFor(intentId)),
				createdAt: input.now,
			})
			intent = stored.row // on a concurrent duplicate, the row that won
			created = stored.inserted
		}
		return { intentId: intent.intentId, token: yield* issuer.tokenFor(intent.intentId), created }
	})

// ---- Binding ---------------------------------------------------------------------------------------

export type BindOutcome =
	| { readonly _tag: "Bound" }
	| { readonly _tag: "AlreadyBound" }
	| { readonly _tag: "Conflict"; readonly reason: "resource_bound_to_other_owner" | "intent_not_owned_by_app" | "unknown_intent" }

const bindToIntent = (
	repo: OwnershipStore,
	intent: SendIntent,
	resource: { readonly resourceKind: string; readonly externalId: string },
	confirmedBy: ResourceBinding["confirmedBy"],
	now: Date,
): Effect.Effect<BindOutcome, DatabaseUnavailable> =>
	Effect.gen(function* () {
		const stored = yield* repo.insertBinding({
			accountId: intent.accountId,
			resourceKind: resource.resourceKind,
			externalId: resource.externalId,
			appId: intent.appId,
			environment: intent.environment,
			intentId: intent.intentId,
			confirmedBy,
			boundAt: now,
		})
		if (stored.row.intentId !== intent.intentId) return { _tag: "Conflict", reason: "resource_bound_to_other_owner" } as const
		return stored.inserted ? ({ _tag: "Bound" } as const) : ({ _tag: "AlreadyBound" } as const)
	})

/**
 * Only for the trusted sending integration (the gateway made the provider call and saw the response).
 * Client-reported resource ids must NOT come through here; token-bearing events confirm them instead.
 */
export const bindTrustedSendResponse = (
	repo: OwnershipStore,
	input: {
		readonly appId: string
		readonly intentId: string
		readonly resourceKind: string
		readonly externalId: string
		readonly now: Date
	},
): Effect.Effect<BindOutcome, DatabaseUnavailable> =>
	Effect.gen(function* () {
		const intent = yield* repo.findIntentById(input.intentId)
		if (Option.isNone(intent)) return { _tag: "Conflict", reason: "unknown_intent" } as const
		if (intent.value.appId !== input.appId) return { _tag: "Conflict", reason: "intent_not_owned_by_app" } as const
		return yield* bindToIntent(repo, intent.value, input, "trusted_send_response", input.now)
	})

// ---- Resolution ------------------------------------------------------------------------------------

export interface Owner {
	readonly appId: string
	readonly environment: Environment
}

export type Resolution =
	| {
			readonly _tag: "Owned"
			readonly owners: ReadonlyArray<Owner>
			readonly via: "correlation_token" | "resource_binding" | "inbound_alias"
	  }
	/** Not resolvable yet (e.g. webhook arrived before the binding). WG-022 retries within a bounded window, then quarantines. */
	| { readonly _tag: "Pending"; readonly reason: "awaiting_binding" }
	| {
			readonly _tag: "Quarantine"
			readonly reason:
				| "unknown_correlation_token"
				| "token_account_mismatch"
				| "binding_conflict"
				| "no_ownership_hint"
				| "unapproved_recipient"
				| "requires_explicit_grant"
	  }

export interface ResolveInput {
	readonly accountId: string
	readonly hints: ReadonlyArray<OwnershipHint>
	readonly now: Date
}

export interface ResolverOptions {
	/**
	 * Resource kinds that are expected to be bound by a send intent shortly (so an unbound one is Pending,
	 * not quarantined). Default: ["email"].
	 */
	readonly deferredResourceKinds?: ReadonlyArray<string>
}

type ResourceHint = Extract<OwnershipHint, { kind: "provider_resource" }>

export const resolveOwnership = (
	repo: OwnershipStore,
	issuer: TokenIssuer,
	input: ResolveInput,
	options: ResolverOptions = {},
): Effect.Effect<Resolution, DatabaseUnavailable> =>
	Effect.gen(function* () {
		const deferred = new Set(options.deferredResourceKinds ?? ["email"])
		const token = input.hints.find((h) => h.kind === "correlation_token")
		const resources = input.hints.filter((h): h is ResourceHint => h.kind === "provider_resource")
		const recipients = input.hints.find((h) => h.kind === "recipient_alias")

		if (token) {
			const intent = yield* repo.findIntentByTokenDigest(yield* issuer.digest(token.token))
			if (Option.isNone(intent)) return { _tag: "Quarantine", reason: "unknown_correlation_token" } as const
			if (intent.value.accountId !== input.accountId) return { _tag: "Quarantine", reason: "token_account_mismatch" } as const
			for (const resource of resources.filter((r) => deferred.has(r.resourceKind))) {
				const outcome = yield* bindToIntent(repo, intent.value, resource, "correlation_token", input.now)
				if (outcome._tag === "Conflict") return { _tag: "Quarantine", reason: "binding_conflict" } as const
			}
			return { _tag: "Owned", owners: [ownerOf(intent.value)], via: "correlation_token" } as const
		}

		if (resources.length > 0) {
			const owners: Owner[] = []
			let awaiting = false
			for (const resource of resources) {
				const binding = yield* repo.findBinding(input.accountId, resource.resourceKind, resource.externalId)
				if (Option.isSome(binding)) owners.push(ownerOf(binding.value))
				else if (deferred.has(resource.resourceKind)) awaiting = true
			}
			const unique = dedupe(owners)
			if (unique.length > 1) return { _tag: "Quarantine", reason: "binding_conflict" } as const
			if (unique.length === 1) return { _tag: "Owned", owners: unique, via: "resource_binding" } as const
			return awaiting
				? ({ _tag: "Pending", reason: "awaiting_binding" } as const)
				: ({ _tag: "Quarantine", reason: "requires_explicit_grant" } as const)
		}

		if (recipients) {
			if (recipients.addresses.length === 0) return { _tag: "Quarantine", reason: "no_ownership_hint" } as const
			const aliases = yield* repo.findAliases(input.accountId, recipients.addresses)
			const owners = dedupe(
				aliases.filter((alias) => alias.accountId === input.accountId && recipients.addresses.includes(alias.address)).map(ownerOf),
			)
			return owners.length > 0
				? ({ _tag: "Owned", owners, via: "inbound_alias" } as const)
				: ({ _tag: "Quarantine", reason: "unapproved_recipient" } as const)
		}

		if (input.hints.some((h) => h.kind === "account")) return { _tag: "Quarantine", reason: "requires_explicit_grant" } as const
		return { _tag: "Quarantine", reason: "no_ownership_hint" } as const
	})

const ownerOf = (row: { readonly appId: string; readonly environment: Environment }): Owner => ({
	appId: row.appId,
	environment: row.environment,
})
const dedupe = (owners: ReadonlyArray<Owner>) => [...new Map(owners.map((o) => [`${o.appId}/${o.environment}`, o])).values()]
