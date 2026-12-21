/**
 * WG-026 (AIR-1860): Standard Webhooks signing for outbound deliveries.
 * Target home: packages/security.
 *
 * - Each subscription has its own `whsec_…` secret (never the inbound provider secret).
 * - Signs the exact HTTP body bytes with a fresh timestamp per attempt.
 * - Rotation overlap: while a new secret is introduced, both secrets sign, and the header carries
 *   space-separated signatures, so receivers on either secret keep verifying.
 */
import { Buffer } from "node:buffer"
import { Webhook } from "standardwebhooks"

/** Bounded rotation overlap: current + at most one previous/next secret. */
export const MAX_ACTIVE_SIGNING_SECRETS = 2

export class SigningError extends Error {
	override readonly name = "SigningError"
}

/** Generates a new 32-byte subscription signing secret in Standard Webhooks `whsec_` form. */
export const generateSigningSecret = (): string =>
	`whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`

export interface SignDeliveryInput {
	/** Stable logical delivery id, reused by every attempt of the same delivery. */
	readonly deliveryId: string
	/** The immutable serialized body that will be sent byte for byte. */
	readonly body: string
	/** Active secrets for the subscription, current first. */
	readonly secrets: ReadonlyArray<string>
	/** Signing time for THIS attempt. */
	readonly now: Date
}

export interface SignedHeaders {
	readonly "webhook-id": string
	readonly "webhook-timestamp": string
	readonly "webhook-signature": string
}

export const signDelivery = (input: SignDeliveryInput): SignedHeaders => {
	if (input.deliveryId.length === 0 || input.deliveryId.includes(" ")) {
		throw new SigningError("deliveryId must be non-empty and contain no spaces")
	}
	if (input.secrets.length === 0) throw new SigningError("no active signing secret")
	if (input.secrets.length > MAX_ACTIVE_SIGNING_SECRETS) {
		throw new SigningError(`at most ${MAX_ACTIVE_SIGNING_SECRETS} active signing secrets`)
	}
	const signatures = input.secrets.map((secret) => new Webhook(secret).sign(input.deliveryId, input.now, input.body))
	return {
		"webhook-id": input.deliveryId,
		"webhook-timestamp": String(Math.floor(input.now.getTime() / 1000)),
		"webhook-signature": signatures.join(" "),
	}
}
