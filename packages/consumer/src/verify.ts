/**
 * Standard Webhooks verification of a gateway delivery (headers `webhook-id`, `webhook-timestamp`,
 * `webhook-signature`). Uses the official `standardwebhooks` library: constant-time HMAC-SHA256 comparison
 * and a fixed 5-minute timestamp tolerance (replays of captured requests outside it are rejected).
 *
 * Verification runs over the exact raw body bytes; never re-serialize JSON before verifying.
 */
import { Webhook, WebhookVerificationError } from "standardwebhooks"
import { decodeEvent, type GatewayEvent } from "./event.ts"

export class InvalidSignatureError extends Error {
	override readonly name = "InvalidSignatureError"
}

export interface VerifiedDelivery {
	/** Stable delivery id (`webhook-id`): the same on every retry and replay of this delivery. */
	readonly deliveryId: string
	/** When this attempt was signed. */
	readonly signedAt: Date
	readonly event: GatewayEvent
}

type WebhookHeaderName = "webhook-id" | "webhook-timestamp" | "webhook-signature"
export type HeaderSource = Headers | Readonly<Partial<Record<WebhookHeaderName, string>>> | Readonly<Record<string, string | undefined>>

const header = (headers: HeaderSource, name: WebhookHeaderName) =>
	headers instanceof Headers ? (headers.get(name) ?? undefined) : (headers as Readonly<Record<string, string | undefined>>)[name]

/**
 * Builds a verifier for up to two active secrets (current first, previous during rotation).
 * Throws InvalidSignatureError for any missing header, bad signature or stale timestamp, and
 * MalformedEventError when an authentic body is not a valid gateway event.
 */
export const makeVerifier = (secrets: ReadonlyArray<string>) => {
	if (secrets.length === 0 || secrets.length > 2) throw new Error("configure one or two signing secrets (current, previous)")
	const verifiers = secrets.map((secret) => new Webhook(secret))
	return (body: string, headers: HeaderSource): VerifiedDelivery => {
		const id = header(headers, "webhook-id")
		const timestamp = header(headers, "webhook-timestamp")
		const signature = header(headers, "webhook-signature")
		if (!id || !timestamp || !signature) throw new InvalidSignatureError("missing webhook headers")
		const required = { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signature }
		const authentic = verifiers.some((verifier) => {
			try {
				verifier.verify(body, required)
				return true
			} catch (error) {
				// The library parses JSON only after the signature checked out: a parse error means an authentic
				// but malformed body, which decodeEvent reports as MalformedEventError (400, not 401).
				return !(error instanceof WebhookVerificationError)
			}
		})
		if (!authentic) throw new InvalidSignatureError("signature verification failed")
		return { deliveryId: id, signedAt: new Date(Number(timestamp) * 1000), event: decodeEvent(body) }
	}
}
