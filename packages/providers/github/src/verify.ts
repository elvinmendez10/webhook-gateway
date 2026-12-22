/**
 * GitHub webhook signature verification (https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries).
 *
 * `X-Hub-Signature-256: sha256=<lowercase hex HMAC-SHA256(secret, raw body)>`, compared in constant time over
 * the exact received bytes. The legacy SHA-1 `X-Hub-Signature` header is ignored. GitHub sends no timestamp,
 * so a captured request can be replayed: the gateway's per-source dedupe on `X-GitHub-Delivery` makes a
 * replay of the same delivery a duplicate (acknowledged, never routed twice).
 */
import { createHmac, timingSafeEqual } from "node:crypto"
import { Effect, Redacted } from "effect"
import { InvalidSignature, type RawRequest, SecretUnavailable } from "@webhook-gateway/contracts"
import { SecretStore } from "@webhook-gateway/core"

const SIGNATURE = /^sha256=([a-f0-9]{64})$/
const DELIVERY = /^[A-Za-z0-9-]{1,100}$/
const EVENT = /^[a-z_]{1,64}$/

export const verifyGitHubWebhook = (request: RawRequest, secretRef: string) =>
	Effect.gen(function* () {
		const header = request.headers.get("x-hub-signature-256")
		const delivery = request.headers.get("x-github-delivery")
		const event = request.headers.get("x-github-event")
		if (!header || !delivery || !event) return yield* new InvalidSignature({ reason: "missing_headers" })
		const digest = SIGNATURE.exec(header.trim())?.[1]
		if (!digest || !DELIVERY.test(delivery) || !EVENT.test(event)) return yield* new InvalidSignature({ reason: "malformed_headers" })
		const store = yield* SecretStore
		const keys = (yield* store.resolve(secretRef)).map((key) => Redacted.value(key)).filter((key) => key.trim())
		if (!keys.length) return yield* new SecretUnavailable({ secretRef })
		const supplied = Buffer.from(digest, "hex")
		// During rotation every listed secret is tried (current first); GitHub signs with exactly one.
		const authentic = keys.some((key) => timingSafeEqual(createHmac("sha256", key).update(request.body).digest(), supplied))
		if (!authentic) return yield* new InvalidSignature({ reason: "no_matching_signature" })
		return { delivery, event }
	})
