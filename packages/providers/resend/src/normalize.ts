/**
 * WG-015 (AIR-1854): parse verified Resend events into normalized parts.
 *
 * Output is either a supported event with provider-agnostic ownership HINTS (never an authorization
 * decision; see core/ownership), or a quarantine result. Quarantine never includes payload values
 * (spec invariant 10), only field paths.
 */
import { Schema } from "effect"
import * as SchemaIssue from "effect/SchemaIssue"
import type { OwnershipHint } from "@webhook-gateway/contracts"
import { CORRELATION_TAG } from "./tags.ts"

/** Resend's documented catalog, checked 2026-12-21 (https://resend.com/docs/webhooks/event-types). */
export const RESEND_EVENT_CATALOG = {
	outbound_email: [
		"email.sent",
		"email.delivered",
		"email.delivery_delayed",
		"email.bounced",
		"email.complained",
		"email.failed",
		"email.scheduled",
		"email.suppressed",
		"email.opened",
		"email.clicked",
	],
	inbound_email: ["email.received"],
	domain: ["domain.created", "domain.updated", "domain.deleted"],
	contact: ["contact.created", "contact.updated", "contact.deleted", "contact.topics.updated"],
	suppression: ["suppression.added", "suppression.removed"],
	topic: ["topic.created", "topic.updated", "topic.deleted"],
	inbox: [
		"inbox.created",
		"inbox.updated",
		"inbox.deleted",
		"inbox.thread.created",
		"inbox.thread.folder.updated",
		"inbox.thread.assigned",
		"inbox.thread.unassigned",
		"inbox.thread.labels.updated",
		"inbox.email.received",
		"inbox.email.sent",
		"inbox.draft.created",
		"inbox.draft.updated",
		"inbox.draft.sent",
		"inbox.draft.deleted",
	],
} as const

export type ResendFamily = keyof typeof RESEND_EVENT_CATALOG

const familyByType = new Map<string, ResendFamily>(
	(Object.entries(RESEND_EVENT_CATALOG) as Array<[ResendFamily, ReadonlyArray<string>]>).flatMap(([family, types]) =>
		types.map((type) => [type, family] as const),
	),
)

export interface ParsedResendEvent {
	readonly nativeType: string
	/** CloudEvents type, e.g. com.resend.email.delivered */
	readonly eventType: string
	readonly family: ResendFamily
	/** Provider timestamp (top-level created_at), kept separate from the gateway's received_at. */
	readonly occurredAt: Date
	/** e.g. email/<id>, inbox/<id>, domain/<id>. Absent when the id is absent. */
	readonly subject: string | undefined
	readonly hints: ReadonlyArray<OwnershipHint>
	/** Original `data`, kept for authorized operators and projection; never sent as-is by default. */
	readonly data: Readonly<Record<string, unknown>>
}

export type ResendQuarantineReason = "invalid_json" | "invalid_envelope" | "invalid_schema" | "unknown_type"

export type ParseResult =
	| { readonly _tag: "Supported"; readonly event: ParsedResendEvent }
	| {
			readonly _tag: "Quarantined"
			readonly reason: ResendQuarantineReason
			readonly nativeType: string | undefined
			readonly paths: ReadonlyArray<string>
	  }

const TagObject = Schema.Record(Schema.String, Schema.String)
const TagArray = Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))
const Addresses = Schema.Array(Schema.String)

const Envelope = Schema.Struct({ type: Schema.String, created_at: Schema.String, data: Schema.Record(Schema.String, Schema.Unknown) })

const OutboundEmailData = Schema.Struct({
	email_id: Schema.optionalKey(Schema.String),
	from: Schema.optionalKey(Schema.String),
	to: Schema.optionalKey(Addresses),
	subject: Schema.optionalKey(Schema.String),
	created_at: Schema.optionalKey(Schema.String),
	broadcast_id: Schema.optionalKey(Schema.String),
	template_id: Schema.optionalKey(Schema.String),
	// Documented as an object; the array form is accepted defensively and normalized.
	tags: Schema.optionalKey(Schema.Union([TagObject, TagArray])),
})

const InboundEmailData = Schema.Struct({
	email_id: Schema.optionalKey(Schema.String),
	from: Schema.optionalKey(Schema.String),
	to: Schema.optionalKey(Addresses),
	cc: Schema.optionalKey(Addresses),
	bcc: Schema.optionalKey(Addresses),
	received_for: Schema.optionalKey(Addresses),
	subject: Schema.optionalKey(Schema.String),
	message_id: Schema.optionalKey(Schema.String),
})

const InboxData = Schema.Struct({ inbox_id: Schema.optionalKey(Schema.String), source: Schema.optionalKey(Schema.Unknown) })
const ResourceData = Schema.Struct({ id: Schema.optionalKey(Schema.String) })

const formatter = SchemaIssue.makeFormatterStandardSchemaV1()

/** Field paths of a schema failure, without the offending values. */
const pathsOf = (error: Schema.SchemaError, prefix = ""): ReadonlyArray<string> => {
	const formatted = formatter(error.issue)
	const paths = formatted.issues.map((issue) => {
		const path = (issue.path ?? []).map((segment) => String(typeof segment === "object" ? segment.key : segment)).join(".")
		return path ? `${prefix}${path}` : prefix.replace(/\.$/, "") || "(root)"
	})
	return [...new Set(paths)]
}

const quarantine = (reason: ResendQuarantineReason, nativeType: string | undefined, paths: ReadonlyArray<string> = []): ParseResult => ({
	_tag: "Quarantined",
	reason,
	nativeType,
	paths,
})

type DataDecode<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly result: ParseResult }

const decodeData = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, data: unknown, nativeType: string): DataDecode<S["Type"]> => {
	const result = Schema.decodeUnknownResult(schema)(data)
	return result._tag === "Success"
		? { ok: true, value: result.success }
		: { ok: false, result: quarantine("invalid_schema", nativeType, pathsOf(result.failure, "data.")) }
}

/** Lower-cases the address part of "Name <addr@host>" or a bare address. */
export const normalizeAddress = (value: string): string => {
	const match = /<([^>]+)>/.exec(value)
	return (match ? match[1]! : value).trim().toLowerCase()
}

export const parseResendEvent = (rawBody: Uint8Array | string): ParseResult => {
	let parsed: unknown
	try {
		parsed = JSON.parse(typeof rawBody === "string" ? rawBody : new TextDecoder("utf-8", { fatal: true }).decode(rawBody))
	} catch {
		return quarantine("invalid_json", undefined)
	}

	const envelopeResult = Schema.decodeUnknownResult(Envelope)(parsed)
	if (envelopeResult._tag === "Failure") {
		const maybeType = (parsed as { type?: unknown } | null)?.type
		return quarantine("invalid_envelope", typeof maybeType === "string" ? maybeType : undefined, pathsOf(envelopeResult.failure))
	}
	const envelope = envelopeResult.success
	const nativeType = envelope.type
	const occurredAt = new Date(envelope.created_at)
	if (Number.isNaN(occurredAt.getTime())) return quarantine("invalid_envelope", nativeType, ["created_at"])

	const family = familyByType.get(nativeType)
	if (!family) return quarantine("unknown_type", nativeType)

	const base = { nativeType, eventType: `com.resend.${nativeType}`, family, occurredAt, data: envelope.data }

	switch (family) {
		case "outbound_email": {
			const decoded = decodeData(OutboundEmailData, envelope.data, nativeType)
			if (!decoded.ok) return decoded.result
			const data = decoded.value
			const tags: Record<string, string> = Array.isArray(data.tags)
				? Object.fromEntries((data.tags as ReadonlyArray<{ name: string; value: string }>).map((t) => [t.name, t.value]))
				: { ...(data.tags as Record<string, string> | undefined) }
			const hints: OwnershipHint[] = []
			const token = tags[CORRELATION_TAG]
			if (token) hints.push({ kind: "correlation_token", token })
			if (data.email_id) hints.push({ kind: "provider_resource", resourceKind: "email", externalId: data.email_id })
			return { _tag: "Supported", event: { ...base, subject: data.email_id ? `email/${data.email_id}` : undefined, hints } }
		}
		case "inbound_email": {
			const decoded = decodeData(InboundEmailData, envelope.data, nativeType)
			if (!decoded.ok) return decoded.result
			const data = decoded.value
			const addresses = [...new Set([...(data.to ?? []), ...(data.cc ?? []), ...(data.received_for ?? [])].map(normalizeAddress))]
			return {
				_tag: "Supported",
				event: { ...base, subject: data.email_id ? `email/${data.email_id}` : undefined, hints: [{ kind: "recipient_alias", addresses }] },
			}
		}
		case "inbox": {
			const decoded = decodeData(InboxData, envelope.data, nativeType)
			if (!decoded.ok) return decoded.result
			const inboxId = decoded.value.inbox_id
			return {
				_tag: "Supported",
				event: {
					...base,
					subject: inboxId ? `inbox/${inboxId}` : undefined,
					hints: inboxId ? [{ kind: "provider_resource", resourceKind: "inbox", externalId: inboxId }] : [{ kind: "account" }],
				},
			}
		}
		default: {
			const decoded = decodeData(ResourceData, envelope.data, nativeType)
			if (!decoded.ok) return decoded.result
			const resourceId = decoded.value.id
			return {
				_tag: "Supported",
				event: {
					...base,
					subject: resourceId ? `${family}/${resourceId}` : undefined,
					hints: resourceId ? [{ kind: "provider_resource", resourceKind: family, externalId: resourceId }] : [{ kind: "account" }],
				},
			}
		}
	}
}
