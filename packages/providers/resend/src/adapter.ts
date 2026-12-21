/** Resend ProviderAdapter (WG-005 contract): verify (WG-014) + normalize (WG-015). */
import { Effect, Redacted } from "effect"
import {
	type ExternalKey,
	NORMALIZED_EVENT_SCHEMA_VERSION,
	type NormalizeOutcome,
	type ProviderAdapter,
	type ProviderName,
	type QuarantinedEvent,
	type SourceRecord,
	type UtcTimestamp,
	type Verified,
} from "@webhook-gateway/contracts"
import { SecretStore } from "@webhook-gateway/core"
import { parseResendEvent } from "./normalize.ts"
import { verifyResendWebhook } from "./verify.ts"

export const RESEND: ProviderName = "resend" as ProviderName

/** Default body cap (2 MiB). Resend webhook payloads carry metadata only (no email bodies/attachments). */
export const RESEND_DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024

const normalize = (verified: Verified, source: SourceRecord): NormalizeOutcome => {
	const parsed = parseResendEvent(verified.body)
	const common = {
		schemaVersion: NORMALIZED_EVENT_SCHEMA_VERSION,
		externalKey: verified.externalKey,
		provider: RESEND,
		sourceId: source.id,
	}
	if (parsed._tag === "Quarantined") {
		const record: QuarantinedEvent = {
			...common,
			reason: parsed.reason,
			paths: parsed.paths,
			...(parsed.nativeType !== undefined ? { providerEventType: parsed.nativeType } : {}),
		}
		return { _tag: "Quarantined", record }
	}
	const { event } = parsed
	return {
		_tag: "Normalized",
		event: {
			...common,
			providerEventType: event.nativeType,
			eventType: event.eventType,
			family: event.family,
			occurredAt: event.occurredAt.toISOString() as UtcTimestamp,
			data: event.data,
			hints: event.hints,
			...(event.subject !== undefined ? { subject: event.subject } : {}),
		},
	}
}

export const makeResendAdapter = (options: { readonly maxBodyBytes?: number } = {}): ProviderAdapter<SecretStore> => ({
	provider: RESEND,
	maxBodyBytes: options.maxBodyBytes ?? RESEND_DEFAULT_MAX_BODY_BYTES,
	verify: (request, source) =>
		Effect.gen(function* () {
			const store = yield* SecretStore
			const secrets = yield* store.resolve(source.secretRef)
			const verified = yield* verifyResendWebhook({
				rawBody: request.body,
				headers: request.headers,
				secrets: secrets.map((secret) => Redacted.value(secret)),
				secretRef: source.secretRef,
			})
			return { externalKey: verified.messageId as ExternalKey, signedAt: verified.signedAt, body: verified.rawBody }
		}),
	normalize: (verified, source) => Effect.sync(() => normalize(verified, source)),
	ownershipHints: (event) => event.hints,
})
