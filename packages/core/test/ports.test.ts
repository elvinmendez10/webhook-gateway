/**
 * WG-004/005 acceptance: adapters register without core edits; test layers are deterministic and
 * network-free; scoped resources are released on shutdown; typed failures can never surface as a valid
 * signature or a successful delivery.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Layer, ManagedRuntime, Option, Redacted } from "effect"
import { InvalidSignature, type ProviderAdapter, type ProviderName, type ExternalKey } from "@webhook-gateway/contracts"
import { decide, fromTransport } from "../src/retry-policy.ts"
import { DuplicateProviderError, makeProviderRegistry } from "../src/registry.ts"
import { DeliveryTransport, GatewayClock, IdGenerator, PayloadStore, SecretStore } from "../src/ports.ts"
import { makeTestClock, makeTestTransport, memorySecretStoreLayer, sequentialIdsLayer } from "../src/testing.ts"

const fakeAdapter = (provider: string, verifies: boolean): ProviderAdapter<SecretStore> => ({
	provider: provider as ProviderName,
	maxBodyBytes: 1024,
	verify: (request) =>
		Effect.gen(function* () {
			const store = yield* SecretStore
			const [secret] = yield* store.resolve("fake")
			return verifies && secret !== undefined && Redacted.value(secret) === "s3cret"
				? { externalKey: "msg_1" as ExternalKey, signedAt: undefined, body: request.body }
				: yield* new InvalidSignature({ reason: "no_matching_signature" })
		}),
	normalize: () => Effect.die("not used"),
	ownershipHints: () => [],
})

describe("provider registry", () => {
	test("a new adapter registers without core edits", () => {
		const registry = makeProviderRegistry([fakeAdapter("resend", true), fakeAdapter("acme-sms", true)])
		expect(registry.providers).toEqual(["acme-sms", "resend"])
		expect(Option.isSome(registry.get("acme-sms"))).toBe(true)
		expect(Option.isNone(registry.get("unknown"))).toBe(true)
	})

	test("duplicate provider names are rejected", () => {
		expect(() => makeProviderRegistry([fakeAdapter("resend", true), fakeAdapter("resend", true)])).toThrow(DuplicateProviderError)
	})

	test("a failed verification is a typed failure, never a Verified value", async () => {
		const request = { headers: new Headers(), body: new Uint8Array([1]), receivedAt: new Date() }
		const run = (adapter: ProviderAdapter<SecretStore>) =>
			Effect.runPromise(
				Effect.exit(adapter.verify(request, {} as never).pipe(Effect.provide(memorySecretStoreLayer({ fake: ["s3cret"] })))),
			)
		expect(Exit.isSuccess(await run(fakeAdapter("ok", true)))).toBe(true)
		const failed = await run(fakeAdapter("bad", false))
		expect(Exit.isFailure(failed)).toBe(true)
		expect(JSON.stringify(failed)).toContain("InvalidSignature")
		const missing = await Effect.runPromise(
			Effect.exit(
				fakeAdapter("ok", true)
					.verify(request, {} as never)
					.pipe(Effect.provide(memorySecretStoreLayer({}))),
			),
		)
		expect(JSON.stringify(missing)).toContain("SecretUnavailable")
	})
})

describe("test layers", () => {
	test("fixed clock and sequential ids are deterministic", async () => {
		const clock = makeTestClock(new Date("2026-12-21T13:00:00Z"))
		const program = Effect.gen(function* () {
			const ids = yield* IdGenerator
			const time = yield* GatewayClock
			const first = yield* ids.next
			const t1 = yield* time.now
			clock.advance(15_000)
			return { first, second: yield* ids.next, t1, t2: yield* time.now }
		})
		const result = await Effect.runPromise(program.pipe(Effect.provide(Layer.mergeAll(clock.layer, sequentialIdsLayer()))))
		expect(result.first).toBe("00000000-0000-4000-8000-000000000001")
		expect(result.second).toBe("00000000-0000-4000-8000-000000000002")
		expect(result.t2.getTime() - result.t1.getTime()).toBe(15_000)
	})

	test("a failing transport can never be recorded as delivered", async () => {
		const transport = makeTestTransport((_, call) =>
			call === 1
				? { _tag: "NetworkError", reason: "timeout", durationMs: 10 }
				: { _tag: "Response", status: 500, retryAfter: undefined, bodyBytesRead: 0, durationMs: 5 },
		)
		const send = Effect.gen(function* () {
			const t = yield* DeliveryTransport
			return yield* t.send({
				url: "https://example.test/hook",
				body: "{}",
				signedHeaders: { "webhook-id": "d", "webhook-timestamp": "1", "webhook-signature": "v1,x" },
			})
		}).pipe(Effect.provide(transport.layer))
		for (let attempt = 1; attempt <= 2; attempt++) {
			const result = await Effect.runPromise(send)
			const decision = decide({ result: fromTransport(result), attempt, firstAttemptAt: new Date(), now: new Date(), random: () => 0.5 })
			expect(decision._tag).not.toBe("Delivered")
		}
		expect(transport.requests).toHaveLength(2)
	})
})

const put = (key: string) =>
	Effect.gen(function* () {
		const store = yield* PayloadStore
		return yield* store.put(new Uint8Array(), { scope: key })
	})

describe("resource lifecycle", () => {
	test("scoped resources are acquired once and released on shutdown", async () => {
		const events: string[] = []
		const PayloadStoreLive = Layer.effect(
			PayloadStore,
			Effect.acquireRelease(
				Effect.sync(() => {
					events.push("open pool")
					return { put: () => Effect.succeed({ _tag: "File" as const, ref: "ref" }), get: () => Effect.succeed(new Uint8Array()) }
				}),
				() => Effect.sync(() => events.push("close pool")),
			),
		)
		const runtime = ManagedRuntime.make(PayloadStoreLive)
		await runtime.runPromise(put("k"))
		await runtime.runPromise(put("k2"))
		expect(events).toEqual(["open pool"])
		await runtime.dispose()
		expect(events).toEqual(["open pool", "close pool"])
	})
})
