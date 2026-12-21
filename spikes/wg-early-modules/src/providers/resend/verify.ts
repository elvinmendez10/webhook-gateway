/**
 * WG-014 (AIR-1851): Resend webhook signature adapter.
 * Target home: packages/providers/resend/verify.ts (wired into the WG-005 adapter contract later).
 *
 * Resend signs with Svix: headers svix-id / svix-timestamp / svix-signature, HMAC-SHA256 over
 * `${id}.${timestamp}.${rawBody}`, endpoint secret `whsec_…` (independent of the sending API key),
 * 5-minute timestamp tolerance enforced by the library.
 */
import { Buffer } from "node:buffer"
import { Data, Effect } from "effect"
import { Webhook, WebhookVerificationError } from "svix"

export type ResendSignatureFailure =
	/** One or more of the three svix-* headers is absent or empty. Maps to 401. */
	| "missing_headers"
	/** Headers present but not in the documented shape. Maps to 401. */
	| "malformed_headers"
	| "timestamp_too_old"
	| "timestamp_too_new"
	/** No configured source secret produced a matching signature. Maps to 401. */
	| "no_matching_signature"
	/** The source has no usable secret: a configuration/availability problem, not bad credentials. Maps to 503. */
	| "no_active_secret"

export class ResendSignatureError extends Data.TaggedError("ResendSignatureError")<{
	readonly reason: ResendSignatureFailure
}> {
	/** WG-013 separates invalid credentials (401) from unavailable secrets (503). */
	get isCredentialFailure(): boolean {
		return this.reason !== "no_active_secret"
	}
}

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
	/** Exact bytes that were verified; normalization (WG-015) parses these, never a re-serialized copy. */
	readonly rawBody: Uint8Array
}

const MAX_ID_LENGTH = 256
const ID_PATTERN = /^[\x21-\x7e]+$/ // printable ASCII, no whitespace
const TIMESTAMP_PATTERN = /^\d{1,12}$/
const SIGNATURE_TOKEN = /^v1a?,[A-Za-z0-9+/]+={0,2}$/
const MAX_SIGNATURE_TOKENS = 10

/** Presence and format checks before the library sees anything (WG-014 checklist item 1). */
export const readResendSignatureHeaders = (headers: Headers): Effect.Effect<ResendSignatureHeaders, ResendSignatureError> =>
	Effect.suspend(() => {
		const svixId = headers.get("svix-id")?.trim() ?? ""
		const svixTimestamp = headers.get("svix-timestamp")?.trim() ?? ""
		const svixSignature = headers.get("svix-signature")?.trim() ?? ""
		if (!svixId || !svixTimestamp || !svixSignature) {
			return Effect.fail(new ResendSignatureError({ reason: "missing_headers" }))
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
			: Effect.fail(new ResendSignatureError({ reason: "malformed_headers" }))
	})

const failureFromLibrary = (error: unknown): ResendSignatureFailure => {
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
	/**
	 * Active signing secrets for this source only (current first, then the previous one during rotation).
	 * Each entry is a `whsec_…` value; loaded by WG-013 for the resolved source.
	 */
	readonly secrets: ReadonlyArray<string>
}

/**
 * Verifies a Resend webhook against the source's secret set.
 * Timestamp failures are independent of the secret and fail immediately; a signature mismatch
 * tries the next secret so normal rotation keeps working.
 */
export const verifyResendWebhook = (input: VerifyResendWebhookInput): Effect.Effect<VerifiedResendMessage, ResendSignatureError> =>
	Effect.gen(function* () {
		const headers = yield* readResendSignatureHeaders(input.headers)
		const secrets = input.secrets.map((secret) => secret.trim()).filter((secret) => secret.length > 0)
		if (secrets.length === 0) {
			return yield* new ResendSignatureError({ reason: "no_active_secret" })
		}
		const rawBody = typeof input.rawBody === "string" ? new TextEncoder().encode(input.rawBody) : input.rawBody
		const payload = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
		const svixHeaders = {
			"svix-id": headers.svixId,
			"svix-timestamp": headers.svixTimestamp,
			"svix-signature": headers.svixSignature,
		}

		let lastFailure: ResendSignatureFailure = "no_matching_signature"
		for (const secret of secrets) {
			let webhook: Webhook
			try {
				webhook = new Webhook(secret)
			} catch {
				// An undecodable configured secret is a configuration problem; try the others.
				lastFailure = "no_active_secret"
				continue
			}
			try {
				webhook.verify(payload, svixHeaders)
				return {
					messageId: headers.svixId,
					signedAt: new Date(Number(headers.svixTimestamp) * 1000),
					rawBody,
				}
			} catch (error) {
				const failure = failureFromLibrary(error)
				if (failure !== "no_matching_signature") {
					return yield* new ResendSignatureError({ reason: failure })
				}
				lastFailure = "no_matching_signature"
			}
		}
		return yield* new ResendSignatureError({ reason: lastFailure })
	})
