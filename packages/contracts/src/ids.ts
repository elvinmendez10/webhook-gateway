/**
 * Schema-backed branded identifiers (WG-005). Database primary keys are UUIDs (WG-007);
 * public source ids appear in provider-facing URLs and are opaque.
 */
import { Schema } from "effect"

const uuid = Schema.String.check(Schema.isUUID())

export const SourceId = uuid.pipe(Schema.brand("SourceId"))
export type SourceId = typeof SourceId.Type

export const ProviderAccountId = uuid.pipe(Schema.brand("ProviderAccountId"))
export type ProviderAccountId = typeof ProviderAccountId.Type

export const AppId = uuid.pipe(Schema.brand("AppId"))
export type AppId = typeof AppId.Type

export const EventId = uuid.pipe(Schema.brand("EventId"))
export type EventId = typeof EventId.Type

export const DeliveryId = uuid.pipe(Schema.brand("DeliveryId"))
export type DeliveryId = typeof DeliveryId.Type

export const WorkId = uuid.pipe(Schema.brand("WorkId"))
export type WorkId = typeof WorkId.Type

export const SendIntentId = uuid.pipe(Schema.brand("SendIntentId"))
export type SendIntentId = typeof SendIntentId.Type

/** Opaque, URL-safe id used in `/hooks/<provider>/:sourceId`. Never derived from internal UUIDs. */
export const SourcePublicId = Schema.String.check(Schema.isPattern(/^src_[A-Za-z0-9]{16,48}$/)).pipe(Schema.brand("SourcePublicId"))
export type SourcePublicId = typeof SourcePublicId.Type

/** Provider-scoped message identity used for deduplication (e.g. Resend's svix-id). */
export const ExternalKey = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,256}$/)).pipe(Schema.brand("ExternalKey"))
export type ExternalKey = typeof ExternalKey.Type

/** Lower-case provider name: "resend", "elevenlabs", … New providers register without core edits. */
export const ProviderName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{1,31}$/)).pipe(Schema.brand("ProviderName"))
export type ProviderName = typeof ProviderName.Type
