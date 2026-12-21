/**
 * WG-004 (AIR-1837): domain ports as Effect services. Core never imports Hono, oRPC, PersistedQueue
 * storage, Drizzle or provider SDKs: adapter packages provide Layers for these services.
 *
 * Repository shapes here are the initial contract; WG-007 (schema), WG-009 (acceptance), WG-025
 * (delivery state machine) refine them against PostgreSQL.
 */
import { Context, type Effect, type Option, type Redacted } from "effect"
import type {
	DatabaseUnavailable,
	DeliveryId,
	PayloadIntegrityError,
	NormalizeOutcome,
	ProviderAdapter,
	SecretUnavailable,
	SourceId,
	SourcePublicId,
	SourceRecord,
	StorageUnavailable,
	Verified,
	WorkItem,
} from "@webhook-gateway/contracts"
import type { DeliveryRequest, TransportConfigError, TransportResult } from "./delivery.ts"
import type { Owner, OwnershipStore, ResolveInput, Resolution } from "./ownership.ts"
import type { Decision } from "./retry-policy.ts"
import type { SubscriptionFilter } from "./filters.ts"

const key = (name: string) => `@webhook-gateway/core/${name}`

export class GatewayClock extends Context.Service<GatewayClock, { readonly now: Effect.Effect<Date> }>()(key("GatewayClock")) {}

/** UUIDv7 in production; deterministic sequence in tests. */
export class IdGenerator extends Context.Service<IdGenerator, { readonly next: Effect.Effect<string> }>()(key("IdGenerator")) {}

export class SecretStore extends Context.Service<
	SecretStore,
	{
		/** All active values for a reference (current first, previous during rotation). Never logged. */
		readonly resolve: (secretRef: string) => Effect.Effect<ReadonlyArray<Redacted.Redacted<string>>, SecretUnavailable>
	}
>()(key("SecretStore")) {}

export class SourceRepository extends Context.Service<
	SourceRepository,
	{ readonly findByPublicId: (publicId: SourcePublicId) => Effect.Effect<Option.Option<SourceRecord>, DatabaseUnavailable> }
>()(key("SourceRepository")) {}

export interface AcceptEventInput {
	readonly source: SourceRecord
	readonly verified: Verified
	readonly outcome: NormalizeOutcome
	readonly receivedAt: Date
	/** SHA-256 (hex) of the verified body: Resend/Svix retries resend identical bytes per message id. */
	readonly rawDigest: string
	/** Already durably stored (encrypted) payload: inline ciphertext or file reference (WG-010). */
	readonly payload: StoredPayload
}

/** Where an encrypted payload lives. Inline ciphertext is stored in PostgreSQL; files hold larger bodies. */
export type StoredPayload = { readonly _tag: "Inline"; readonly ciphertext: Uint8Array } | { readonly _tag: "File"; readonly ref: string }

export type AcceptOutcome =
	| { readonly _tag: "Accepted"; readonly eventId: string }
	/** Authenticated but unroutable (unknown type, invalid schema): stored restricted, no work row. */
	| { readonly _tag: "Quarantined"; readonly eventId: string }
	| { readonly _tag: "Duplicate"; readonly eventId: string }
	/** Same external key, different body: recorded as a restricted conflict, never re-routed. */
	| { readonly _tag: "Conflict"; readonly eventId: string }

export class EventRepository extends Context.Service<
	EventRepository,
	{
		/** One transaction: dedupe, persist payload reference + event + initial work row (WG-009). */
		readonly accept: (input: AcceptEventInput) => Effect.Effect<AcceptOutcome, DatabaseUnavailable>
	}
>()(key("EventRepository")) {}

export class PayloadStore extends Context.Service<
	PayloadStore,
	{
		/** Encrypts and durably stores bytes BEFORE the event transaction commits; failure means "do not acknowledge". */
		readonly put: (
			bytes: Uint8Array,
			context: { readonly scope: string; readonly forceFile?: boolean },
		) => Effect.Effect<StoredPayload, StorageUnavailable>
		/** Only for a fresh file known to have lost a deduplication race. */
		readonly discardUncommitted?: (ref: string) => Effect.Effect<void>
		readonly get: (
			stored: StoredPayload,
			context: { readonly scope: string },
		) => Effect.Effect<Uint8Array, StorageUnavailable | PayloadIntegrityError>
	}
>()(key("PayloadStore")) {}

/** Trusted ownership mappings (send intents, resource bindings, inbound aliases). */
export class OwnershipRepository extends Context.Service<OwnershipRepository, OwnershipStore>()(key("OwnershipRepository")) {}

export class OwnershipResolver extends Context.Service<
	OwnershipResolver,
	{ readonly resolve: (input: ResolveInput) => Effect.Effect<Resolution, DatabaseUnavailable> }
>()(key("OwnershipResolver")) {}

export interface ActiveSubscription {
	readonly subscriptionId: string
	readonly subscriptionVersionId: string
	readonly revision: number
	readonly owner: Owner
	readonly destinationId: string
	readonly url: string
	readonly secretRef: string
	readonly projection: string
	readonly filter: SubscriptionFilter
}

export class SubscriptionRepository extends Context.Service<
	SubscriptionRepository,
	{
		/**
		 * Enabled subscriptions (active immutable revision) of the given AUTHORIZED owners on a source.
		 * Callers then apply the event-type allowlist and filter with `matchesSubscription`.
		 */
		readonly listActive: (
			sourceId: SourceId,
			owners: ReadonlyArray<Owner>,
		) => Effect.Effect<ReadonlyArray<ActiveSubscription>, DatabaseUnavailable>
	}
>()(key("SubscriptionRepository")) {}

export interface ClaimedDelivery {
	readonly deliveryId: DeliveryId
	readonly leaseToken: string
	readonly attempt: number
	readonly firstAttemptAt: Date
	readonly request: Omit<DeliveryRequest, "signedHeaders">
	readonly secretRef: string
}

export class DeliveryRepository extends Context.Service<
	DeliveryRepository,
	{
		/** Leased claim; a stale lease token can never mutate a newer attempt (WG-025). */
		readonly claim: (
			deliveryId: DeliveryId,
			leaseToken: string,
			leaseUntil: Date,
		) => Effect.Effect<Option.Option<ClaimedDelivery>, DatabaseUnavailable>
		readonly recordAttempt: (input: {
			readonly deliveryId: DeliveryId
			readonly leaseToken: string
			readonly result: TransportResult
			readonly decision: Decision
		}) => Effect.Effect<"recorded" | "stale_lease", DatabaseUnavailable>
	}
>()(key("DeliveryRepository")) {}

export class WorkRepository extends Context.Service<
	WorkRepository,
	{
		readonly listDue: (now: Date, limit: number) => Effect.Effect<ReadonlyArray<WorkItem>, DatabaseUnavailable>
		readonly markPublished: (item: WorkItem) => Effect.Effect<void, DatabaseUnavailable>
	}
>()(key("WorkRepository")) {}

export class ProviderRegistry extends Context.Service<
	ProviderRegistry,
	{
		readonly get: (provider: string) => Option.Option<ProviderAdapter<SecretStore>>
		readonly providers: ReadonlyArray<string>
	}
>()(key("ProviderRegistry")) {}

export class DeliveryTransport extends Context.Service<
	DeliveryTransport,
	{ readonly send: (request: DeliveryRequest) => Effect.Effect<TransportResult, TransportConfigError> }
>()(key("DeliveryTransport")) {}
