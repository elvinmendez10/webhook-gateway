/**
 * Normalized event model (WG-005). The gateway versions THESE contracts, not the provider payloads.
 * Events are immutable; provider-specific additive fields stay in `data`.
 */
import { Schema } from "effect"
import { ExternalKey, ProviderName, SourceId } from "./ids.ts"
import { UtcTimestamp } from "./primitives.ts"

export const NORMALIZED_EVENT_SCHEMA_VERSION = 1 as const

/**
 * Provider-agnostic ownership hints. Hints only say WHERE to look; authorization is decided by the
 * ownership resolver (WG-011/016). A hint alone never grants access.
 */
export const OwnershipHint = Schema.Union([
	/** Gateway-issued correlation token found in the event (e.g. Resend tag gw_ct). */
	Schema.Struct({ kind: Schema.Literal("correlation_token"), token: Schema.String }),
	/** A provider resource with an owner mapping: email, inbox, domain, conversation, agent, … */
	Schema.Struct({ kind: Schema.Literal("provider_resource"), resourceKind: Schema.String, externalId: Schema.String }),
	/** Inbound recipients, resolvable only through approved aliases. */
	Schema.Struct({ kind: Schema.Literal("recipient_alias"), addresses: Schema.Array(Schema.String) }),
	/** Account-level event: needs an explicit restricted grant. */
	Schema.Struct({ kind: Schema.Literal("account") }),
])
export type OwnershipHint = typeof OwnershipHint.Type

export const NormalizedEvent = Schema.Struct({
	schemaVersion: Schema.Literal(NORMALIZED_EVENT_SCHEMA_VERSION),
	externalKey: ExternalKey,
	provider: ProviderName,
	sourceId: SourceId,
	/** Native provider type, preserved as sent, e.g. "email.delivered". */
	providerEventType: Schema.String,
	/** CloudEvents type, e.g. "com.resend.email.delivered". */
	eventType: Schema.String,
	/** Provider-defined family used for policy, e.g. "outbound_email". */
	family: Schema.String,
	subject: Schema.optionalKey(Schema.String),
	/** Provider timestamp; the gateway's received_at is stored separately. */
	occurredAt: Schema.optionalKey(UtcTimestamp),
	data: Schema.Record(Schema.String, Schema.Unknown),
	hints: Schema.Array(OwnershipHint),
})
export type NormalizedEvent = typeof NormalizedEvent.Type

export const QUARANTINE_REASONS = ["invalid_json", "invalid_envelope", "invalid_schema", "unknown_type"] as const

/** Restricted record for authenticated events that cannot be routed. Never fans out. Paths only, no values. */
export const QuarantinedEvent = Schema.Struct({
	schemaVersion: Schema.Literal(NORMALIZED_EVENT_SCHEMA_VERSION),
	externalKey: ExternalKey,
	provider: ProviderName,
	sourceId: SourceId,
	providerEventType: Schema.optionalKey(Schema.String),
	reason: Schema.Literals(QUARANTINE_REASONS),
	paths: Schema.Array(Schema.String),
})
export type QuarantinedEvent = typeof QuarantinedEvent.Type

export type NormalizeOutcome =
	| { readonly _tag: "Normalized"; readonly event: NormalizedEvent }
	| { readonly _tag: "Quarantined"; readonly record: QuarantinedEvent }
