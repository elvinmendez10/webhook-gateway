/** Live layer composition for the ingress pipeline (shared by main.ts and integration tests). */
import { Effect, Layer, Redacted } from "effect"
import type { ProviderAdapter } from "@webhook-gateway/contracts"
import { PayloadStore, providerRegistryLayer, SecretStore } from "@webhook-gateway/core"
import {
	databaseLayer,
	eventRepositoryLayer,
	importPayloadKeys,
	makePayloadStore,
	type PayloadStoreOptions,
	sourceRepositoryLayer,
} from "@webhook-gateway/db"
import { SECRET_REFS } from "@webhook-gateway/security"

/** SecretStore reference holding "<keyId>:<base64 32 bytes>" payload encryption keys, current first. */
export const PAYLOAD_KEYS_REF = SECRET_REFS.payloadKeys

export const payloadStoreFromSecrets = (options: Omit<PayloadStoreOptions, "keys">) =>
	Layer.effect(
		PayloadStore,
		Effect.gen(function* () {
			const secrets = yield* SecretStore
			const values = (yield* secrets.resolve(PAYLOAD_KEYS_REF)).map((value) => Redacted.value(value))
			const keys = yield* Effect.tryPromise({
				try: () => importPayloadKeys(values),
				catch: () => new Error("invalid payload encryption keys"),
			})
			return makePayloadStore({ ...options, keys })
		}),
	)

export interface IngressLayerOptions {
	readonly databaseUrl: string
	/** PEM of a private CA for the database (e.g. Supabase). */
	readonly databaseCa?: string | undefined
	readonly databasePoolMax?: number
	readonly payloads: Omit<PayloadStoreOptions, "keys">
	readonly secretLayer: Layer.Layer<SecretStore>
	readonly adapters: ReadonlyArray<ProviderAdapter<SecretStore>>
}

export const makeIngressLayer = (options: IngressLayerOptions) =>
	Layer.mergeAll(
		Layer.mergeAll(sourceRepositoryLayer, eventRepositoryLayer).pipe(
			Layer.provide(databaseLayer(options.databaseUrl, { ca: options.databaseCa, max: options.databasePoolMax })),
		),
		payloadStoreFromSecrets(options.payloads).pipe(Layer.provide(options.secretLayer)),
		options.secretLayer,
		providerRegistryLayer(options.adapters),
	)
