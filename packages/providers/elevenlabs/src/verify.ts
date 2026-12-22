import { createHmac, timingSafeEqual } from "node:crypto"
import { ElevenLabsClient, ElevenLabsError } from "@elevenlabs/elevenlabs-js"
import { Effect, Redacted } from "effect"
import { InvalidSignature, SecretUnavailable, type RawRequest } from "@webhook-gateway/contracts"
import { SecretStore } from "@webhook-gateway/core"

// The SDK only needs the webhook secret. Never resolve a call-management credential here.
const webhooks = new ElevenLabsClient({ apiKey: "verification-only" }).webhooks
export const verifyElevenLabsWebhook = (request: RawRequest, secretRef: string) =>
	Effect.gen(function* () {
		const header = request.headers.get("elevenlabs-signature")
		if (!header) return yield* new InvalidSignature({ reason: "missing_headers" })
		const parts = header.split(",").map((part) => part.trim())
		const timestamp = parts.find((p) => /^t=\d{1,12}$/.test(p))?.slice(2)
		const digest = parts.find((p) => /^v0=[a-f0-9]{64}$/.test(p))?.slice(3)
		if (parts.length !== 2 || !timestamp || !digest) return yield* new InvalidSignature({ reason: "malformed_headers" })
		const signedAt = new Date(Number(timestamp) * 1000)
		const age = request.receivedAt.getTime() - signedAt.getTime()
		if (age > 30 * 60_000) return yield* new InvalidSignature({ reason: "timestamp_too_old" })
		if (age < -30 * 60_000) return yield* new InvalidSignature({ reason: "timestamp_too_new" })
		const store = yield* SecretStore
		const keys = (yield* store.resolve(secretRef)).map((key) => Redacted.value(key)).filter((key) => key.trim())
		if (!keys.length) return yield* new SecretUnavailable({ secretRef })
		const supplied = Buffer.from(digest, "hex")
		for (const key of keys) {
			const expected = createHmac("sha256", key)
				.update(timestamp + ".")
				.update(request.body)
				.digest()
			if (!timingSafeEqual(expected, supplied)) continue
			// Only authenticate the original bytes. Do not silently replace malformed UTF-8 or strip a BOM.
			let raw: string
			try {
				raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(request.body)
			} catch {
				return { signedAt, value: undefined }
			}
			const value: unknown = yield* Effect.tryPromise({
				try: async () => {
					try {
						return await webhooks.constructEvent(raw, parts.join(","), key)
					} catch (error) {
						// The pinned SDK parses JSON after authentication. Preserve signed malformed input for quarantine.
						if (error instanceof SyntaxError) return undefined
						throw error
					}
				},
				catch: (error) =>
					error instanceof ElevenLabsError && error.statusCode === 400
						? new InvalidSignature({ reason: "no_matching_signature" })
						: new SecretUnavailable({ secretRef }),
			})
			return { signedAt, value }
		}
		return yield* new InvalidSignature({ reason: "no_matching_signature" })
	})
