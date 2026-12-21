/**
 * Provider adapter contract (WG-005). New providers implement this and register with the
 * ProviderRegistry (packages/core) without core edits.
 */
import type { Effect } from "effect"
import type { Environment } from "./primitives.ts"
import type { InvalidSignature, SecretUnavailable } from "./errors.ts"
import type { NormalizeOutcome, NormalizedEvent, OwnershipHint } from "./events.ts"
import type { ExternalKey, ProviderAccountId, ProviderName, SourceId, SourcePublicId } from "./ids.ts"

/** The request exactly as received: bytes are never parsed before verification. */
export interface RawRequest {
	readonly headers: Headers
	readonly body: Uint8Array
	readonly receivedAt: Date
}

export interface SourceRecord {
	readonly id: SourceId
	readonly publicId: SourcePublicId
	readonly provider: ProviderName
	readonly providerAccountId: ProviderAccountId
	/** Owning organization; every row written for this source is scoped to it (WG-007). */
	readonly orgId: string
	readonly environment: Environment
	/** Reference into the SecretStore; never the secret itself. */
	readonly secretRef: string
	/** active and deprecated sources accept events (deprecated = being retired); disabled sources do not. */
	readonly status: "active" | "deprecated" | "disabled"
}

export interface Verified {
	/** Provider-scoped dedupe key, e.g. Resend svix-id. */
	readonly externalKey: ExternalKey
	readonly signedAt: Date | undefined
	/** Exact verified bytes. */
	readonly body: Uint8Array
}

/**
 * `R` lets an adapter require services (e.g. the SecretStore) without the contract depending on them.
 * verify must fail (never succeed) on anything other than a valid signature.
 */
export interface ProviderAdapter<R = never> {
	readonly provider: ProviderName
	/** Hard cap on request bytes read for this provider. */
	readonly maxBodyBytes: number
	/** Persist projected deliveries in the encrypted payload store. */
	readonly protectDeliveryBody?: boolean
	readonly verify: (request: RawRequest, source: SourceRecord) => Effect.Effect<Verified, InvalidSignature | SecretUnavailable, R>
	/** Never fails: unknown or malformed authenticated input becomes a Quarantined record. */
	readonly normalize: (verified: Verified, source: SourceRecord) => Effect.Effect<NormalizeOutcome>
	readonly ownershipHints: (event: NormalizedEvent) => ReadonlyArray<OwnershipHint>
}
