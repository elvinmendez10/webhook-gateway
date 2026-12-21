import { createHmac, timingSafeEqual } from "node:crypto"
import { Effect, Redacted } from "effect"
import { InvalidSignature, SecretUnavailable, type RawRequest } from "@webhook-gateway/contracts"
import { SecretStore } from "@webhook-gateway/core"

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
			if (timingSafeEqual(expected, supplied)) return signedAt
		}
		return yield* new InvalidSignature({ reason: "no_matching_signature" })
	})
