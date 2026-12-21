/**
 * SecretStore adapters (WG-003/004). Secrets are addressed by reference (e.g. "resend/prod/webhook");
 * values are wrapped in Redacted and never appear in errors or logs.
 *
 * - envSecretStoreLayer: production via deployment-injected environment (container/platform secrets),
 *   and development. Reference "resend/prod/webhook" reads SECRET_RESEND_PROD_WEBHOOK. Several values
 *   (rotation: current first) are space-separated.
 * - fileSecretStoreLayer: development only; an untracked JSON file { "<ref>": ["value", …] }.
 */
import { Effect, Layer, Redacted } from "effect"
import { SecretUnavailable } from "@webhook-gateway/contracts"
import { SecretStore } from "@webhook-gateway/core"

export const envVarForSecretRef = (secretRef: string): string =>
	`SECRET_${secretRef
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")}`

const toValues = (raw: string | undefined) =>
	(raw ?? "")
		.split(/\s+/)
		.map((value) => value.trim())
		.filter((value) => value.length > 0)

export const envSecretStoreLayer = (env: Readonly<Record<string, string | undefined>>) =>
	Layer.succeed(SecretStore, {
		resolve: (secretRef) => {
			const values = toValues(env[envVarForSecretRef(secretRef)])
			return values.length > 0
				? Effect.succeed(values.map((value) => Redacted.make(value)))
				: Effect.fail(new SecretUnavailable({ secretRef }))
		},
	})

export const fileSecretStoreLayer = (path: string) =>
	Layer.effect(
		SecretStore,
		Effect.gen(function* () {
			const parsed = yield* Effect.tryPromise({
				try: async () => JSON.parse(await Bun.file(path).text()) as unknown,
				catch: () => new SecretUnavailable({ secretRef: `file:${path}` }),
			}).pipe(Effect.orElseSucceed(() => ({}) as unknown))
			const table = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>
			return {
				resolve: (secretRef: string) => {
					const entry = table[secretRef]
					const values = Array.isArray(entry) ? entry.filter((v): v is string => typeof v === "string" && v.length > 0) : []
					return values.length > 0
						? Effect.succeed(values.map((value) => Redacted.make(value)))
						: Effect.fail(new SecretUnavailable({ secretRef }))
				},
			}
		}),
	)
