import { createHash } from "node:crypto"
import { Effect } from "effect"
import {
	NORMALIZED_EVENT_SCHEMA_VERSION,
	type ExternalKey,
	type NormalizeOutcome,
	type ProviderAdapter,
	type ProviderName,
	type QuarantinedEvent,
	type UtcTimestamp,
} from "@webhook-gateway/contracts"
import type { SecretStore } from "@webhook-gateway/core"
import { verifyElevenLabsWebhook } from "./verify.ts"

export const ELEVENLABS_PROVIDER = "elevenlabs" as const
const provider = ELEVENLABS_PROVIDER as ProviderName
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(v)
const unixTime = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 253402300799
const parse = (body: Uint8Array): unknown => {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body))
	} catch {
		return undefined
	}
}

function validate(value: unknown) {
	if (value === undefined) return { reason: "invalid_json", paths: [] } as const
	if (
		!record(value) ||
		typeof value.type !== "string" ||
		!/^[a-zA-Z0-9_.-]{1,100}$/.test(value.type) ||
		!unixTime(value.event_timestamp) ||
		!record(value.data)
	)
		return { reason: "invalid_envelope", paths: ["type", "event_timestamp", "data"] } as const
	const { type, data, event_timestamp: time } = value
	if (type === "flows_generation" || type === "flows_template_run") {
		const run = type === "flows_template_run"
		const terminal = data.status === "completed" || data.status === "failed"
		const validResult = run
			? id(data.template_id) && id(data.version_id) && record(data.outputs) && Object.values(data.outputs).every(record)
			: data.status === "completed"
				? typeof data.content_url === "string" &&
					data.content_url.startsWith("https://") &&
					URL.canParse(data.content_url) &&
					typeof data.content_mime_type === "string"
				: typeof data.failure_reason === "string" && typeof data.error_message === "string"
		if (!id(data.id) || !terminal || !validResult) return { reason: "invalid_schema", paths: ["data.id", "data.status", "data"] } as const
		// A template may be shared. Only the exact run or generation confers access.
		return {
			type,
			data,
			time,
			family: "flows",
			subject: type + "/" + data.id,
			identity: type + ":" + data.id,
			hints: [{ kind: "provider_resource", resourceKind: type, externalId: data.id }],
		} as const
	}
	if (type === "reception.call.completed" || type === "reception.message.created" || type === "reception.quote_request.created") {
		const eventId = value.event_id
		const resource =
			type === "reception.call.completed"
				? data.conversation_id
				: type === "reception.message.created"
					? data.message_id
					: data.quote_request_id
		if (!id(data.workspace_id) || !id(resource) || typeof eventId !== "string" || !/^[A-Za-z0-9_:-]{1,200}$/.test(eventId))
			return { reason: "invalid_schema", paths: ["event_id", "data.workspace_id", "data"] } as const
		// Resellers can receive events for many customer workspaces on the same source.
		const workspace = data.workspace_id
		const identity =
			type +
			":" +
			createHash("sha256")
				.update(JSON.stringify([workspace, eventId]))
				.digest("hex")
		return {
			type,
			data,
			time,
			family: "reception",
			subject: type + "/" + resource,
			identity,
			hints: [{ kind: "provider_resource", resourceKind: "reception_workspace", externalId: workspace }],
		} as const
	}
	if (type === "voice_removal_notice" || type === "voice_removal_notice_withdrawn" || type === "voice_removed") {
		const voice = data.voice_id
		if (!id(voice)) return { reason: "invalid_schema", paths: ["data.voice_id"] } as const
		if (type === "voice_removal_notice" && !unixTime(data.future_removal_timestamp))
			return { reason: "invalid_schema", paths: ["data.future_removal_timestamp"] } as const
		if (
			data.suggested_voices !== undefined &&
			(!Array.isArray(data.suggested_voices) ||
				data.suggested_voices.length > 3 ||
				!data.suggested_voices.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((v) => typeof v === "string")))
		)
			return { reason: "invalid_schema", paths: ["data.suggested_voices"] } as const
		// A voice can receive multiple separate removal notices. Suggested alternatives never confer ownership.
		return {
			type,
			data,
			time,
			family: "voice",
			subject: "voices/" + voice,
			identity: type + ":" + voice + ":" + time,
			hints: [{ kind: "provider_resource", resourceKind: "voice", externalId: voice }],
		} as const
	}
	const { agent_id: agent, conversation_id: conversation } = data
	if (!id(agent) || !id(conversation)) return { reason: "invalid_schema", paths: ["data.agent_id", "data.conversation_id"] } as const
	switch (type) {
		case "post_call_transcription":
			if (!Array.isArray(data.transcript) || !data.transcript.every(record))
				return { reason: "invalid_schema", paths: ["data.transcript"] } as const
			break
		case "post_call_audio":
			if (
				typeof data.full_audio !== "string" ||
				!data.full_audio.length ||
				data.full_audio.length % 4 !== 0 ||
				!/^[A-Za-z0-9+/]+={0,2}$/.test(data.full_audio)
			)
				return { reason: "invalid_schema", paths: ["data.full_audio"] } as const
			break
		case "call_initiation_failure":
			if (typeof data.failure_reason !== "string" || !data.failure_reason.trim())
				return { reason: "invalid_schema", paths: ["data.failure_reason"] } as const
			break
		default:
			return { reason: "unknown_type", paths: ["type"] } as const
	}
	return {
		type,
		data,
		time,
		family: "conversation",
		subject: "conversations/" + conversation,
		identity: type + ":" + conversation,
		hints: [
			{ kind: "provider_resource", resourceKind: "conversation", externalId: conversation },
			{ kind: "provider_resource", resourceKind: "agent", externalId: agent },
		],
	} as const
}

export const makeElevenLabsAdapter = ({ maxBodyBytes = 64 * 1024 * 1024 } = {}): ProviderAdapter<SecretStore> => {
	// Ingress immediately normalizes the same bytes. Avoid parsing a large recording twice.
	const cache = new WeakMap<Uint8Array, ReturnType<typeof validate>>()
	return {
		provider,
		maxBodyBytes,
		protectDeliveryBody: true,
		verify: (request, source) =>
			Effect.gen(function* () {
				const { signedAt, value } = yield* verifyElevenLabsWebhook(request, source.secretRef)
				const body = request.body
				const parsed = validate(value)
				cache.set(body, parsed)
				// Invalid signed input must never reserve a valid conversation's identity.
				const externalKey = (
					"reason" in parsed ? "quarantine:" + createHash("sha256").update(body).digest("hex") : parsed.identity
				) as ExternalKey
				return { body, signedAt, externalKey }
			}),
		normalize: (verified, source) =>
			Effect.sync((): NormalizeOutcome => {
				const parsed = cache.get(verified.body) ?? validate(parse(verified.body))
				cache.delete(verified.body)
				const common = { schemaVersion: NORMALIZED_EVENT_SCHEMA_VERSION, externalKey: verified.externalKey, provider, sourceId: source.id }
				if (parsed.reason !== undefined)
					return { _tag: "Quarantined", record: { ...common, reason: parsed.reason, paths: parsed.paths } satisfies QuarantinedEvent }
				return {
					_tag: "Normalized",
					event: {
						...common,
						providerEventType: parsed.type,
						eventType: "com.elevenlabs." + parsed.type,
						family: parsed.family,
						subject: parsed.subject,
						occurredAt: new Date(parsed.time * 1000).toISOString() as UtcTimestamp,
						data: parsed.data,
						hints: parsed.hints,
					},
				}
			}),
		ownershipHints: (event) => event.hints,
	}
}
