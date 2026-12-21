/** Provider registry (WG-005): adapters register here; core never switches on provider names. */
import { Layer, Option } from "effect"
import type { ProviderAdapter } from "@webhook-gateway/contracts"
import { ProviderRegistry, type SecretStore } from "./ports.ts"

export class DuplicateProviderError extends Error {
	override readonly name = "DuplicateProviderError"
}

export const makeProviderRegistry = (adapters: ReadonlyArray<ProviderAdapter<SecretStore>>): ProviderRegistry["Service"] => {
	const byName = new Map<string, ProviderAdapter<SecretStore>>()
	for (const adapter of adapters) {
		if (byName.has(adapter.provider)) throw new DuplicateProviderError(`provider "${adapter.provider}" registered twice`)
		byName.set(adapter.provider, adapter)
	}
	return {
		get: (provider) => Option.fromNullishOr(byName.get(provider)),
		providers: [...byName.keys()].toSorted(),
	}
}

export const providerRegistryLayer = (adapters: ReadonlyArray<ProviderAdapter<SecretStore>>) =>
	Layer.succeed(ProviderRegistry, makeProviderRegistry(adapters))
