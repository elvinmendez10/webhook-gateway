/**
 * WG-014 (AIR-1851): Resend webhook signature verification.
 *
 * Resend signs with Svix: headers svix-id / svix-timestamp / svix-signature, HMAC-SHA256 over
 * `${id}.${timestamp}.${rawBody}`, endpoint secret `whsec_…` (independent of the sending API key),
 * 5-minute timestamp tolerance enforced by the library.
 *
 * Errors: InvalidSignature (→ 401) for anything about the request; SecretUnavailable (→ 503) when the
 * source has no usable secret, which is a configuration/availability problem, not bad credentials.
 */
import { Buffer } from "node:buffer"
import { Effect } from "effect"
import { Webhook, WebhookVerificationError } from "svix"
import { InvalidSignature, SecretUnavailable, type InvalidSignatureReason } from "@webhook-gateway/contracts"

export interface ResendSignatureHeaders {
	readonly svixId: string
	readonly svixTimestamp: string
	readonly svixSignature: string
}

export interface VerifiedResendMessage {
	/** Source-scoped deduplication key (WG-009/014). Never email_id + type. */
	readonly messageId: string
	/** Provider signing time from svix-timestamp, kept apart from received_at. */
	readonly signedAt: Date
	/** Exact bytes that were verified; normalization parses these, never a re-serialized copy. */
	readonly rawBody: Uint8Array
}

const MAX_ID_LENGTH = 256
const ID_PATTERN = /^[\x21-\x7e]+$/ // printable ASCII, no whitespace
const TIMESTAMP_PATTERN = /^\d{1,12}$/
const SIGNATURE_TOKEN = /^v1a?,[A-Za-z0-9+/]+={0,2}$/
const MAX_SIGNATURE_TOKENS = 10

/** Presence and format checks before the library sees anything. */
export const readResendSignatureHeaders = (headers: Headers): Effect.Effect<ResendSignatureHeaders, InvalidSignature> =>
	Effect.suspend(() => {
		const svixId = headers.get("svix-id")?.trim() ?? ""
		const svixTimestamp = headers.get("svix-timestamp")?.trim() ?? ""
		const svixSignature = headers.get("svix-signature")?.trim() ?? ""
		if (!svixId || !svixTimestamp || !svixSignature) {
			return Effect.fail(new InvalidSignature({ reason: "missing_headers" }))
		}
		const tokens = svixSignature.split(" ").filter((token) => token.length > 0)
		const wellFormed =
			svixId.length <= MAX_ID_LENGTH &&
			ID_PATTERN.test(svixId) &&
			TIMESTAMP_PATTERN.test(svixTimestamp) &&
			tokens.length > 0 &&
			tokens.length <= MAX_SIGNATURE_TOKENS &&
			tokens.every((token) => SIGNATURE_TOKEN.test(token))
		return wellFormed
			? Effect.succeed({ svixId, svixTimestamp, svixSignature })
			: Effect.fail(new InvalidSignature({ reason: "malformed_headers" }))
	})

const reasonFromLibrary = (error: unknown): InvalidSignatureReason => {
	const message = error instanceof WebhookVerificationError || error instanceof Error ? error.message : ""
	if (message.includes("too old")) return "timestamp_too_old"
	if (message.includes("too new")) return "timestamp_too_new"
	if (message.includes("Missing required headers")) return "missing_headers"
	if (message.includes("Invalid Signature Headers")) return "malformed_headers"
	return "no_matching_signature"
}

export interface VerifyResendWebhookInput {
	/** The request body exactly as received. Never a parsed and re-stringified copy. */
	readonly rawBody: Uint8Array | string
	readonly headers: Headers
	/** Active `whsec_…` secrets for this source only: current first, then the previous one during rotation. */
	readonly secrets: ReadonlyArray<string>
	/** Reference the secrets were loaded from; used only to label SecretUnavailable. */
	readonly secretRef: string
}

/**
 * Timestamp failures are independent of the secret and fail immediately; a signature mismatch tries the
 * next secret so normal rotation keeps working.
 */
export const verifyResendWebhook = (
	input: VerifyResendWebhookInput,
): Effect.Effect<VerifiedResendMessage, InvalidSignature | SecretUnavailable> =>
	Effect.gen(function* () {
		const headers = yield* readResendSignatureHeaders(input.headers)
		const webhooks: Webhook[] = []
		for (const secret of input.secrets) {
			try {
				if (secret.trim()) webhooks.push(new Webhook(secret.trim()))
			} catch {
				// An undecodable configured secret is a configuration problem; the others may still work.
			}
		}
		if (webhooks.length === 0) return yield* new SecretUnavailable({ secretRef: input.secretRef })

		const rawBody = typeof input.rawBody === "string" ? new TextEncoder().encode(input.rawBody) : input.rawBody
		const payload = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
		const svixHeaders = { "svix-id": headers.svixId, "svix-timestamp": headers.svixTimestamp, "svix-signature": headers.svixSignature }

		for (const webhook of webhooks) {
			try {
				webhook.verify(payload, svixHeaders)
				return { messageId: headers.svixId, signedAt: new Date(Number(headers.svixTimestamp) * 1000), rawBody }
			} catch (error) {
				const reason = reasonFromLibrary(error)
				if (reason !== "no_matching_signature") return yield* new InvalidSignature({ reason })
			}
		}
		return yield* new InvalidSignature({ reason: "no_matching_signature" })
	})
