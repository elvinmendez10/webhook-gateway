/**
 * WG-014 → WG-015 → WG-016 end to end through the registered adapter:
 * signed Resend webhook → adapter.verify (SecretStore) → adapter.normalize → core resolveOwnership.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test"
import { Effect, Exit } from "effect"
import type { ProviderAccountId, SourceId, SourcePublicId, SourceRecord } from "@webhook-gateway/contracts"
import {
	bindTrustedSendResponse,
	createSendIntent,
	makeProviderRegistry,
	makeTokenIssuer,
	resolveOwnership,
	type Resolution,
} from "@webhook-gateway/core"
import { makeMemoryOwnershipStore, memorySecretStoreLayer, sequentialUuid } from "@webhook-gateway/core/testing"
import { signResend, TEST_NOW, testSecret } from "@webhook-gateway/testing"
import { buildSendTags, CORRELATION_TAG, makeResendAdapter } from "../src/index.ts"

const secret = testSecret()
const source: SourceRecord = {
	id: "00000000-0000-4000-8000-0000000000aa" as SourceId,
	publicId: "src_TestSourcePublic01" as SourcePublicId,
	provider: "resend" as never,
	providerAccountId: "00000000-0000-4000-8000-0000000000bb" as ProviderAccountId,
	orgId: "00000000-0000-4000-8000-0000000000cc",
	environment: "production",
	secretRef: "resend/prod/webhook",
	status: "active",
}
const registry = makeProviderRegistry([makeResendAdapter()])
const adapter = registry.get("resend").pipe((o) =>
	o._tag === "Some"
		? o.value
		: (() => {
				throw new Error("resend not registered")
			})(),
)
const issuer = await Effect.runPromise(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32))))
const newIntentId = sequentialUuid()

beforeAll(() => setSystemTime(TEST_NOW))
afterAll(() => setSystemTime())

type Store = ReturnType<typeof makeMemoryOwnershipStore>["store"]

const webhook = (
	store: Store,
	event: { type: string; emailId?: string; tags?: Record<string, string>; svixId?: string },
): Promise<Resolution> => {
	const body = JSON.stringify({
		type: event.type,
		created_at: "2026-12-21T12:59:58.000Z",
		data: { email_id: event.emailId, from: "App <noreply@acme.dev>", to: ["user@example.com"], subject: "Hi", tags: event.tags },
	})
	const request = {
		headers: signResend({ secret, body, ...(event.svixId ? { id: event.svixId } : {}) }),
		body: new TextEncoder().encode(body),
		receivedAt: TEST_NOW,
	}
	return Effect.runPromise(
		Effect.gen(function* () {
			const verified = yield* adapter.verify(request, source)
			const outcome = yield* adapter.normalize(verified, source)
			if (outcome._tag !== "Normalized") return yield* Effect.die(new Error(`unexpected quarantine ${outcome.record.reason}`))
			expect(outcome.event).toMatchObject({
				provider: "resend",
				sourceId: source.id,
				externalKey: verified.externalKey,
				eventType: `com.resend.${event.type}`,
			})
			return yield* resolveOwnership(store, issuer, {
				accountId: source.providerAccountId,
				hints: adapter.ownershipHints(outcome.event),
				now: TEST_NOW,
			})
		}).pipe(Effect.provide(memorySecretStoreLayer({ [source.secretRef]: [secret] }))),
	)
}

const intent = (store: Store, appId: string, key: string) =>
	Effect.runPromise(
		createSendIntent(store, issuer, {
			appId,
			environment: "production",
			accountId: source.providerAccountId,
			idempotencyKey: key,
			now: TEST_NOW,
			newIntentId,
		}),
	)

describe("Resend adapter end to end", () => {
	test("webhook before send response is routed once logically", async () => {
		const { store, bindings } = makeMemoryOwnershipStore()
		const issued = await intent(store, "agt-engine", "welcome-42")
		expect(await webhook(store, { type: "email.sent", emailId: "em_1", tags: { [CORRELATION_TAG]: issued.token } })).toEqual({
			_tag: "Owned",
			owners: [{ appId: "agt-engine", environment: "production" }],
			via: "correlation_token",
		})
		expect(
			await Effect.runPromise(
				bindTrustedSendResponse(store, {
					appId: "agt-engine",
					intentId: issued.intentId,
					resourceKind: "email",
					externalId: "em_1",
					now: TEST_NOW,
				}),
			),
		).toEqual({ _tag: "AlreadyBound" })
		expect(await webhook(store, { type: "email.delivered", emailId: "em_1" })).toMatchObject({ _tag: "Owned", via: "resource_binding" })
		expect(bindings.size).toBe(1)
	})

	test("spoofed tags grant nothing; two webhook ids for one email keep one binding", async () => {
		const { store, bindings } = makeMemoryOwnershipStore()
		expect(await webhook(store, { type: "email.sent", emailId: "em_4", tags: { app_id: "agt-engine" } })).toEqual({
			_tag: "Pending",
			reason: "awaiting_binding",
		})
		expect(
			await webhook(store, { type: "email.sent", emailId: "em_5", tags: { gw_ct: "gwt_forgedforgedforgedforgedforgedforgedforg" } }),
		).toEqual({
			_tag: "Quarantine",
			reason: "unknown_correlation_token",
		})
		const issued = await intent(store, "agt-engine", "opens")
		for (const svixId of ["msg_open_a", "msg_open_b"]) {
			expect(await webhook(store, { type: "email.opened", emailId: "em_7", tags: { gw_ct: issued.token }, svixId })).toMatchObject({
				_tag: "Owned",
			})
		}
		expect([...bindings.values()].filter((b) => b.externalId === "em_7")).toHaveLength(1)
	})

	test("missing source secret surfaces as SecretUnavailable, not as a bad signature", async () => {
		const body = JSON.stringify({ type: "email.sent", created_at: "2026-12-21T12:59:58.000Z", data: {} })
		const exit = await Effect.runPromise(
			Effect.exit(
				adapter.verify({ headers: signResend({ secret, body }), body: new TextEncoder().encode(body), receivedAt: TEST_NOW }, source),
			).pipe(Effect.provide(memorySecretStoreLayer({}))),
		)
		expect(Exit.isFailure(exit)).toBe(true)
		expect(JSON.stringify(exit)).toContain("SecretUnavailable")
	})

	test("unknown authenticated types become a quarantine record with the source and external key", async () => {
		const body = JSON.stringify({ type: "email.teleported", created_at: "2026-12-21T12:59:58.000Z", data: {} })
		const outcome = await Effect.runPromise(
			Effect.gen(function* () {
				const verified = yield* adapter.verify(
					{ headers: signResend({ secret, body, id: "msg_q1" }), body: new TextEncoder().encode(body), receivedAt: TEST_NOW },
					source,
				)
				return yield* adapter.normalize(verified, source)
			}).pipe(Effect.provide(memorySecretStoreLayer({ [source.secretRef]: [secret] }))),
		)
		expect(outcome as unknown).toEqual({
			_tag: "Quarantined",
			record: {
				schemaVersion: 1,
				externalKey: "msg_q1",
				provider: "resend",
				sourceId: source.id,
				reason: "unknown_type",
				paths: [],
				providerEventType: "email.teleported",
			},
		})
	})
})

describe("send tags", () => {
	test("caller tags cannot use the reserved gw_ prefix; the correlation tag is appended", async () => {
		expect(await Effect.runPromise(buildSendTags([{ name: "category", value: "welcome" }], "gwt_x"))).toEqual([
			{ name: "category", value: "welcome" },
			{ name: "gw_ct", value: "gwt_x" },
		])
		for (const bad of [[{ name: "gw_ct", value: "forged" }], [{ name: "GW_app", value: "x" }], [{ name: "bad tag", value: "x" }]]) {
			expect((await Effect.runPromise(Effect.exit(buildSendTags(bad, "gwt_x"))))._tag).toBe("Failure")
		}
	})
})
