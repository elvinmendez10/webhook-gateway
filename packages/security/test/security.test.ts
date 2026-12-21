import { describe, expect, test } from "bun:test"
import { Effect, Exit, Redacted } from "effect"
import { Webhook } from "standardwebhooks"
import { SecretStore } from "@webhook-gateway/core"
import {
	envSecretStoreLayer,
	envVarForSecretRef,
	fileSecretStoreLayer,
	generateSigningSecret,
	signDelivery,
	SigningError,
} from "../src/index.ts"

describe("Standard Webhooks signing", () => {
	const body = JSON.stringify({ specversion: "1.0", id: "evt_1", data: { ok: true } })

	test("signatures verify with the official library; tampering fails", () => {
		const secret = generateSigningSecret()
		const headers = signDelivery({ deliveryId: "dlv_1", body, secrets: [secret], now: new Date() })
		expect(() => new Webhook(secret).verify(body, { ...headers })).not.toThrow()
		expect(() => new Webhook(secret).verify(body.replace("true", "false"), { ...headers })).toThrow()
	})

	test("rotation overlap: two secrets sign, receivers on either verify; bounded to two", () => {
		const [current, next] = [generateSigningSecret(), generateSigningSecret()]
		const headers = signDelivery({ deliveryId: "dlv_2", body, secrets: [next, current], now: new Date() })
		expect(headers["webhook-signature"].split(" ")).toHaveLength(2)
		expect(() => new Webhook(current).verify(body, { ...headers })).not.toThrow()
		expect(() => new Webhook(next).verify(body, { ...headers })).not.toThrow()
		expect(() => signDelivery({ deliveryId: "d", body, secrets: [current, next, generateSigningSecret()], now: new Date() })).toThrow(
			SigningError,
		)
		expect(() => signDelivery({ deliveryId: "d", body, secrets: [], now: new Date() })).toThrow(SigningError)
		expect(() => signDelivery({ deliveryId: "has space", body, secrets: [current], now: new Date() })).toThrow(SigningError)
	})
})

const resolve = (ref: string) =>
	Effect.gen(function* () {
		const store = yield* SecretStore
		return (yield* store.resolve(ref)).map((v) => Redacted.value(v))
	})

describe("secret stores", () => {
	test("env store maps references to SECRET_* variables and supports rotation sets", async () => {
		expect(envVarForSecretRef("resend/prod/webhook")).toBe("SECRET_RESEND_PROD_WEBHOOK")
		const layer = envSecretStoreLayer({ SECRET_RESEND_PROD_WEBHOOK: "whsec_new whsec_old" })
		expect(await Effect.runPromise(resolve("resend/prod/webhook").pipe(Effect.provide(layer)))).toEqual(["whsec_new", "whsec_old"])
	})

	test("missing secrets fail with SecretUnavailable and never leak values", async () => {
		const layer = envSecretStoreLayer({ SECRET_OTHER: "whsec_supersecret" })
		const exit = await Effect.runPromise(Effect.exit(resolve("resend/prod/webhook").pipe(Effect.provide(layer))))
		expect(Exit.isFailure(exit)).toBe(true)
		expect(JSON.stringify(exit)).toContain("SecretUnavailable")
		expect(JSON.stringify(exit)).not.toContain("supersecret")
	})

	test("resolved values are Redacted when printed", async () => {
		const layer = envSecretStoreLayer({ SECRET_A: "whsec_hidden" })
		const values = await Effect.runPromise(
			Effect.gen(function* () {
				return yield* (yield* SecretStore).resolve("a")
			}).pipe(Effect.provide(layer)),
		)
		expect(String(values[0])).not.toContain("whsec_hidden")
		expect(JSON.stringify(values)).not.toContain("whsec_hidden")
	})

	test("file store reads an untracked JSON file; a missing file behaves as empty", async () => {
		const path = `${import.meta.dir}/../.tmp-secrets-${crypto.randomUUID()}.json`
		await Bun.write(path, JSON.stringify({ "resend/dev/webhook": ["whsec_dev"] }))
		try {
			expect(await Effect.runPromise(resolve("resend/dev/webhook").pipe(Effect.provide(fileSecretStoreLayer(path))))).toEqual(["whsec_dev"])
		} finally {
			await Bun.file(path).delete()
		}
		const missing = await Effect.runPromise(
			Effect.exit(resolve("x").pipe(Effect.provide(fileSecretStoreLayer("/nonexistent/secrets.json")))),
		)
		expect(JSON.stringify(missing)).toContain("SecretUnavailable")
	})
})
