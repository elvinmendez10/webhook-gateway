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
const parse = (body: Uint8Array): unknown => {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
	} catch {
		return undefined
	}
}

function validate(value: unknown) {
	if (value === undefined) return { reason: "invalid_json", paths: [] } as const
	if (
		!record(value) ||
		!id(value.type) ||
		typeof value.event_timestamp !== "number" ||
		!Number.isSafeInteger(value.event_timestamp) ||
		value.event_timestamp < 0 ||
		value.event_timestamp > 253402300799 ||
		!record(value.data)
	)
		return { reason: "invalid_envelope", paths: ["type", "event_timestamp", "data"] } as const
	const { type, data } = value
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
	return { type, data, agent, conversation, time: value.event_timestamp } as const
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
				const signedAt = yield* verifyElevenLabsWebhook(request, source.secretRef)
				const body = request.body
				const parsed = validate(parse(body))
				cache.set(body, parsed)
				// Invalid signed input must never reserve a valid conversation's identity.
				const externalKey = (
					"reason" in parsed ? "quarantine:" + createHash("sha256").update(body).digest("hex") : parsed.type + ":" + parsed.conversation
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
						family: "conversation",
						subject: "conversations/" + parsed.conversation,
						occurredAt: new Date(parsed.time * 1000).toISOString() as UtcTimestamp,
						data: parsed.data,
						hints: [
							{ kind: "provider_resource", resourceKind: "conversation", externalId: parsed.conversation },
							{ kind: "provider_resource", resourceKind: "agent", externalId: parsed.agent },
						],
					},
				}
			}),
		ownershipHints: (event) => event.hints,
	}
}
