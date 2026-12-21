/**
 * Test implementations of core ports (WG-004): fixed clock, deterministic ids, in-memory ownership
 * store, in-memory secrets and a scripted transport. Exported as `@webhook-gateway/core/testing`.
 * No network, no database.
 */
import { Effect, Layer, Option, Redacted } from "effect"
import { SecretUnavailable } from "@webhook-gateway/contracts"
import type { DeliveryRequest, TransportResult } from "./delivery.ts"
import type { InboundAlias, OwnershipStore, ResourceBinding, SendIntent } from "./ownership.ts"
import { DeliveryTransport, GatewayClock, IdGenerator, OwnershipRepository, SecretStore } from "./ports.ts"

/** A clock that only moves when told to. */
export const makeTestClock = (start: Date) => {
	let current = start.getTime()
	return {
		layer: Layer.succeed(GatewayClock, { now: Effect.sync(() => new Date(current)) }),
		advance: (ms: number) => {
			current += ms
		},
		now: () => new Date(current),
	}
}

/** Deterministic, valid UUIDs: 00000000-0000-4000-8000-000000000001, …0002, … */
export const sequentialUuid = (start = 1) => {
	let n = start
	return () => `00000000-0000-4000-8000-${(n++).toString(16).padStart(12, "0")}`
}

export const sequentialIdsLayer = (start = 1) => {
	const next = sequentialUuid(start)
	return Layer.succeed(IdGenerator, { next: Effect.sync(next) })
}

export const memorySecretStoreLayer = (secrets: Readonly<Record<string, ReadonlyArray<string>>>) =>
	Layer.succeed(SecretStore, {
		resolve: (secretRef) => {
			const values = secrets[secretRef]
			return values && values.length > 0
				? Effect.succeed(values.map((value) => Redacted.make(value)))
				: Effect.fail(new SecretUnavailable({ secretRef }))
		},
	})

/** Scripted transport: records every request and answers with the next scripted result. */
export const makeTestTransport = (script: (request: DeliveryRequest, call: number) => TransportResult) => {
	const requests: DeliveryRequest[] = []
	return {
		requests,
		layer: Layer.succeed(DeliveryTransport, {
			send: (request) =>
				Effect.sync(() => {
					requests.push(request)
					return script(request, requests.length)
				}),
		}),
	}
}

const bindingKey = (accountId: string, kind: string, id: string) => `${accountId}/${kind}/${id}`

/**
 * In-memory OwnershipStore mirroring the unique constraints WG-007/011 enforce in PostgreSQL:
 * (appId, idempotencyKey), tokenDigest, (accountId, resourceKind, externalId).
 */
export const makeMemoryOwnershipStore = (aliases: ReadonlyArray<InboundAlias> = []) => {
	const intents = new Map<string, SendIntent>()
	const bindings = new Map<string, ResourceBinding>()
	const store: OwnershipStore = {
		findIntentByIdempotencyKey: (appId, key) =>
			Effect.sync(() => Option.fromNullishOr([...intents.values()].find((i) => i.appId === appId && i.idempotencyKey === key))),
		findIntentById: (id) => Effect.sync(() => Option.fromNullishOr(intents.get(id))),
		findIntentByTokenDigest: (digest) =>
			Effect.sync(() => Option.fromNullishOr([...intents.values()].find((i) => i.tokenDigest === digest))),
		insertIntent: (intent) =>
			Effect.sync(() => {
				const existing = [...intents.values()].find(
					(i) => (i.appId === intent.appId && i.idempotencyKey === intent.idempotencyKey) || i.tokenDigest === intent.tokenDigest,
				)
				if (existing) return { row: existing, inserted: false }
				intents.set(intent.intentId, intent)
				return { row: intent, inserted: true }
			}),
		findBinding: (accountId, kind, id) => Effect.sync(() => Option.fromNullishOr(bindings.get(bindingKey(accountId, kind, id)))),
		insertBinding: (binding) =>
			Effect.sync(() => {
				const k = bindingKey(binding.accountId, binding.resourceKind, binding.externalId)
				const existing = bindings.get(k)
				if (existing) return { row: existing, inserted: false }
				bindings.set(k, binding)
				return { row: binding, inserted: true }
			}),
		findAliases: (accountId, addresses) =>
			Effect.sync(() => aliases.filter((a) => a.accountId === accountId && addresses.includes(a.address))),
	}
	return { store, intents, bindings, layer: Layer.succeed(OwnershipRepository, store) }
}
