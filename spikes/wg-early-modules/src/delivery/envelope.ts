/**
 * WG-026 (AIR-1860): deterministic CloudEvents envelope.
 * The body is serialized ONCE per logical delivery and stored (PG, WG-025). Every HTTP attempt reuses
 * those exact bytes; only the signature headers change. Hence canonical serialization: the same
 * projection always yields the same bytes.
 * Target home: packages/core (envelope model) + packages/contracts (schema, WG-005).
 */
export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue }

export interface EnvelopeInput {
	/** Stable gateway event id (not the delivery id, not the provider message id). */
	readonly id: string
	/** e.g. "/sources/elevenlabs-prod" */
	readonly source: string
	/** e.g. "com.resend.email.delivered", "com.elevenlabs.post_call_transcription" */
	readonly type: string
	readonly subject?: string
	readonly time: Date
	readonly schemaversion: string
	/** Projected (possibly redacted) data for this subscription. Never the raw provider payload by default. */
	readonly data: JsonValue
}

export class EnvelopeError extends Error {
	override readonly name = "EnvelopeError"
}

const canonical = (value: unknown, path: string): JsonValue => {
	if (value === null || typeof value === "boolean" || typeof value === "string") return value
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new EnvelopeError(`non-finite number at ${path}`)
		return value
	}
	if (Array.isArray(value)) return value.map((item, index) => canonical(item, `${path}[${index}]`))
	if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		const out: Record<string, JsonValue> = {}
		for (const key of Object.keys(value).sort()) {
			const child = (value as Record<string, unknown>)[key]
			if (child === undefined) continue // omit absent optional fields rather than inventing nulls
			out[key] = canonical(child, `${path}.${key}`)
		}
		return out
	}
	throw new EnvelopeError(`unsupported value (${typeof value}) at ${path}`)
}

const requireText = (name: string, value: string | undefined) => {
	if (value !== undefined && value.trim().length === 0) throw new EnvelopeError(`${name} must not be empty`)
}

/** Serializes a CloudEvents 1.0 JSON envelope with a fixed attribute order and canonical (sorted-key) data. */
export const serializeEnvelope = (input: EnvelopeInput): string => {
	requireText("id", input.id)
	requireText("source", input.source)
	requireText("type", input.type)
	requireText("subject", input.subject)
	requireText("schemaversion", input.schemaversion)
	if (Number.isNaN(input.time.getTime())) throw new EnvelopeError("time is invalid")

	const envelope: Record<string, JsonValue> = {
		specversion: "1.0",
		id: input.id,
		source: input.source,
		type: input.type,
	}
	if (input.subject !== undefined) envelope.subject = input.subject
	envelope.time = input.time.toISOString()
	envelope.datacontenttype = "application/json"
	envelope.schemaversion = input.schemaversion
	envelope.data = canonical(input.data, "data")
	return JSON.stringify(envelope)
}
