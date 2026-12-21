/**
 * Signed fixture generator: build gateway-shaped deliveries for your own tests and local development,
 * byte-for-byte like the gateway's (canonical envelope, Standard Webhooks signature).
 */
import { Webhook } from "standardwebhooks"
import type { GatewayEvent } from "./event.ts"

const canonical = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(canonical)
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {}
		for (const key of Object.keys(value).toSorted()) {
			const child = (value as Record<string, unknown>)[key]
			if (child !== undefined) out[key] = canonical(child)
		}
		return out
	}
	return value
}

export interface FixtureEventInput {
	readonly type: string
	readonly data?: Readonly<Record<string, unknown>>
	readonly id?: string
	readonly source?: string
	readonly subject?: string
	readonly time?: Date
}

/** A gateway event and its exact body (same attribute order and sorted data keys as the gateway). */
export const fixtureEvent = (input: FixtureEventInput): { readonly event: GatewayEvent; readonly body: string } => {
	const event: GatewayEvent = {
		specversion: "1.0",
		id: input.id ?? crypto.randomUUID(),
		source: input.source ?? "/sources/src_fixture000000000000",
		type: input.type,
		...(input.subject !== undefined ? { subject: input.subject } : {}),
		time: (input.time ?? new Date()).toISOString(),
		datacontenttype: "application/json",
		schemaversion: "1",
		data: (canonical(input.data ?? {}) ?? {}) as Readonly<Record<string, unknown>>,
	}
	return { event, body: JSON.stringify(event) }
}

/** Signs a body like the gateway does for one attempt. Retries reuse `deliveryId` with a new timestamp. */
export const signFixture = (input: {
	readonly secret: string
	readonly body: string
	readonly deliveryId?: string
	readonly at?: Date
}) => {
	const deliveryId = input.deliveryId ?? crypto.randomUUID()
	const at = input.at ?? new Date()
	return {
		"content-type": "application/json",
		"webhook-id": deliveryId,
		"webhook-timestamp": String(Math.floor(at.getTime() / 1000)),
		"webhook-signature": new Webhook(input.secret).sign(deliveryId, at, input.body),
	}
}

/** A ready-to-send signed Request for a fixture event (e.g. `consumer.handle(fixtureRequest(...))`). */
export const fixtureRequest = (input: {
	readonly url?: string
	readonly secret: string
	readonly event: FixtureEventInput
	readonly deliveryId?: string
	readonly at?: Date
}) => {
	const { body } = fixtureEvent(input.event)
	const headers = signFixture({
		secret: input.secret,
		body,
		...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
		...(input.at !== undefined ? { at: input.at } : {}),
	})
	return new Request(input.url ?? "http://localhost/webhooks/gateway", { method: "POST", headers, body })
}

/** A random `whsec_` signing secret for tests. */
export const fixtureSecret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`
