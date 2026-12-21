/**
 * In-memory OwnershipStore for tests (target home: packages/testing). Mirrors the unique constraints
 * WG-011 must enforce in PostgreSQL: (appId, idempotencyKey), tokenDigest, (sourceId, emailId).
 */
import { Effect, Option } from "effect"
import type { EmailBinding, InboundAlias, OwnershipStore, SendIntent } from "../providers/resend/ownership.ts"

export const makeMemoryOwnershipStore = (aliases: ReadonlyArray<InboundAlias> = []) => {
	const intents = new Map<string, SendIntent>()
	const bindings = new Map<string, EmailBinding>()
	const store: OwnershipStore = {
		findIntentByIdempotencyKey: (appId, key) =>
			Effect.sync(() => Option.fromNullishOr([...intents.values()].find((i) => i.appId === appId && i.idempotencyKey === key))),
		findIntentById: (id) => Effect.sync(() => Option.fromNullishOr(intents.get(id))),
		findIntentByTokenDigest: (digest) => Effect.sync(() => Option.fromNullishOr([...intents.values()].find((i) => i.tokenDigest === digest))),
		insertIntent: (intent) =>
			Effect.sync(() => {
				const existing = [...intents.values()].find(
					(i) => (i.appId === intent.appId && i.idempotencyKey === intent.idempotencyKey) || i.tokenDigest === intent.tokenDigest,
				)
				if (existing) return { row: existing, inserted: false }
				intents.set(intent.intentId, intent)
				return { row: intent, inserted: true }
			}),
		findBinding: (sourceId, emailId) => Effect.sync(() => Option.fromNullishOr(bindings.get(`${sourceId}/${emailId}`))),
		insertBinding: (binding) =>
			Effect.sync(() => {
				const key = `${binding.sourceId}/${binding.emailId}`
				const existing = bindings.get(key)
				if (existing) return { row: existing, inserted: false }
				bindings.set(key, binding)
				return { row: binding, inserted: true }
			}),
		findAliases: (sourceId, addresses) => Effect.sync(() => aliases.filter((a) => a.sourceId === sourceId && addresses.includes(a.address))),
	}
	return { store, intents, bindings }
}
