/**
 * The CloudEvents 1.0 envelope the gateway delivers (see packages/contracts envelope.ts, schemaversion "1").
 * `id` is the stable gateway event id: identical for every endpoint of the same application that receives
 * this event, and across redeliveries and replays. The delivery id is the `webhook-id` header instead.
 */
export interface GatewayEvent<Data = Readonly<Record<string, unknown>>, Type extends string = string> {
	readonly specversion: "1.0"
	readonly id: string
	/** e.g. "/sources/src_…" */
	readonly source: string
	/** e.g. "com.resend.email.delivered" */
	readonly type: Type
	readonly subject?: string
	/** Provider event time (ISO 8601). Use it for ordering decisions, never the arrival order. */
	readonly time: string
	readonly datacontenttype: "application/json"
	readonly schemaversion: string
	/** Projected provider data; `{}` under the "minimal" projection. */
	readonly data: Data
}

export class MalformedEventError extends Error {
	override readonly name = "MalformedEventError"
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

const text = (record: Record<string, unknown>, key: string) => {
	const value = record[key]
	if (typeof value !== "string" || value.length === 0) throw new MalformedEventError(`missing or invalid "${key}"`)
	return value
}

/** Decodes and validates a delivery body. Throws MalformedEventError (field names only, never values). */
export const decodeEvent = (body: string): GatewayEvent => {
	let parsed: unknown
	try {
		parsed = JSON.parse(body)
	} catch {
		throw new MalformedEventError("body is not JSON")
	}
	if (!isRecord(parsed)) throw new MalformedEventError("body is not an object")
	if (parsed.specversion !== "1.0") throw new MalformedEventError('unsupported "specversion"')
	if (parsed.datacontenttype !== "application/json") throw new MalformedEventError('unsupported "datacontenttype"')
	const time = text(parsed, "time")
	if (Number.isNaN(Date.parse(time))) throw new MalformedEventError('invalid "time"')
	if (parsed.subject !== undefined && typeof parsed.subject !== "string") throw new MalformedEventError('invalid "subject"')
	if (!isRecord(parsed.data)) throw new MalformedEventError('"data" is not an object')
	return {
		specversion: "1.0",
		id: text(parsed, "id"),
		source: text(parsed, "source"),
		type: text(parsed, "type"),
		...(typeof parsed.subject === "string" ? { subject: parsed.subject } : {}),
		time,
		datacontenttype: "application/json",
		schemaversion: text(parsed, "schemaversion"),
		data: parsed.data,
	}
}

/** Event time as a Date, for conditional ("only if newer") state updates. */
export const eventTime = (event: Pick<GatewayEvent, "time">) => new Date(event.time)
