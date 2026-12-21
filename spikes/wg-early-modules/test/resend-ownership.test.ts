/**
 * WG-016 acceptance: webhook-before-send-response is ultimately routed exactly once logically; duplicate
 * intent returns existing identity; conflicting token/email mapping quarantines; spoofed tag does not grant access.
 * The flow runs end to end through WG-014 verify → WG-015 normalize → WG-016 resolve.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test"
import { Effect } from "effect"
import { verifyResendWebhook } from "../src/providers/resend/verify.ts"
import { normalizeResendEvent } from "../src/providers/resend/normalize.ts"
import {
	bindTrustedSendResponse,
	buildSendTags,
	CORRELATION_TAG,
	createSendIntent,
	makeTokenIssuer,
	resolveOwnership,
	type Resolution,
} from "../src/providers/resend/ownership.ts"
import { makeMemoryOwnershipStore } from "../src/testing/memory-ownership-store.ts"
import { signResend, TEST_NOW, testSecret } from "../src/testing/resend-fixtures.ts"

const SOURCE = "src_resend_prod"
const sourceSecret = testSecret()
const issuer = await Effect.runPromise(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32))))
let ids = 0
const newIntentId = () => `int_${++ids}`

beforeAll(() => setSystemTime(TEST_NOW))
afterAll(() => setSystemTime())

/** A signed Resend webhook as it would hit ingress, run through verify + normalize + resolve. */
const deliverWebhook = (
	store: ReturnType<typeof makeMemoryOwnershipStore>["store"],
	event: { type: string; emailId?: string; tags?: Record<string, string>; svixId?: string; sourceId?: string },
): Promise<Resolution> => {
	const body = JSON.stringify({
		type: event.type,
		created_at: "2026-12-21T12:59:58.000Z",
		data: { email_id: event.emailId, from: "App <noreply@acme.dev>", to: ["user@example.com"], subject: "Hi", tags: event.tags },
	})
	return Effect.runPromise(
		Effect.gen(function* () {
			const verified = yield* verifyResendWebhook({ rawBody: body, headers: signResend({ secret: sourceSecret, body, ...(event.svixId ? { id: event.svixId } : {}) }), secrets: [sourceSecret] })
			const normalized = normalizeResendEvent(verified.rawBody)
			if (normalized._tag !== "Supported") return yield* Effect.die(new Error(`unexpected quarantine ${normalized.reason}`))
			return yield* resolveOwnership(store, issuer, { sourceId: event.sourceId ?? SOURCE, hint: normalized.event.ownership, now: TEST_NOW })
		}),
	)
}

const intent = (store: ReturnType<typeof makeMemoryOwnershipStore>["store"], appId: string, key: string, sourceId = SOURCE) =>
	Effect.runPromise(createSendIntent(store, issuer, { appId, environment: "production", sourceId, idempotencyKey: key, now: TEST_NOW, newIntentId }))

describe("WG-016 send intents", () => {
	test("duplicate intent returns the existing identity and the same token", async () => {
		const { store, intents } = makeMemoryOwnershipStore()
		const first = await intent(store, "agt-engine", "order-123")
		const second = await intent(store, "agt-engine", "order-123")
		expect(first.created).toBe(true)
		expect(second).toEqual({ ...first, created: false })
		expect(intents.size).toBe(1)
		expect(first.token).toMatch(/^gwt_[A-Za-z0-9_-]{43}$/)
		expect(first.tag).toEqual({ name: CORRELATION_TAG, value: first.token })
	})

	test("the same idempotency key in another app is a different intent", async () => {
		const { store } = makeMemoryOwnershipStore()
		const a = await intent(store, "agt-engine", "k1")
		const b = await intent(store, "qalitycs", "k1")
		expect(a.intentId).not.toBe(b.intentId)
		expect(a.token).not.toBe(b.token)
	})

	test("only the token digest is stored, never the token", async () => {
		const { store, intents } = makeMemoryOwnershipStore()
		const issued = await intent(store, "agt-engine", "k-digest")
		expect(JSON.stringify([...intents.values()])).not.toContain(issued.token)
	})

	test("caller tags cannot use the reserved gw_ prefix; the correlation tag is appended", async () => {
		const ok = await Effect.runPromise(buildSendTags([{ name: "category", value: "welcome" }], "gwt_x"))
		expect(ok).toEqual([{ name: "category", value: "welcome" }, { name: "gw_ct", value: "gwt_x" }])
		for (const bad of [[{ name: "gw_ct", value: "forged" }], [{ name: "GW_app", value: "x" }], [{ name: "bad tag", value: "x" }]]) {
			const exit = await Effect.runPromise(Effect.exit(buildSendTags(bad, "gwt_x")))
			expect(exit._tag).toBe("Failure")
		}
	})
})

describe("WG-016 resolution", () => {
	test("webhook before send response: routed via token, then the send response binds idempotently", async () => {
		const { store, bindings } = makeMemoryOwnershipStore()
		const issued = await intent(store, "agt-engine", "welcome-42")

		const early = await deliverWebhook(store, { type: "email.sent", emailId: "em_1", tags: { [CORRELATION_TAG]: issued.token } })
		expect(early).toEqual({ _tag: "Owned", owners: [{ appId: "agt-engine", environment: "production" }], via: "correlation_token" })

		const bound = await Effect.runPromise(bindTrustedSendResponse(store, { appId: "agt-engine", intentId: issued.intentId, emailId: "em_1", now: TEST_NOW }))
		expect(bound).toEqual({ _tag: "AlreadyBound" })
		expect(bindings.size).toBe(1)

		// A later event without the tag resolves through the binding to the same single owner.
		const later = await deliverWebhook(store, { type: "email.delivered", emailId: "em_1" })
		expect(later).toEqual({ _tag: "Owned", owners: [{ appId: "agt-engine", environment: "production" }], via: "email_binding" })
	})

	test("untagged webhook before binding is pending, then resolves once bound", async () => {
		const { store } = makeMemoryOwnershipStore()
		const issued = await intent(store, "agt-engine", "pending-1")
		expect(await deliverWebhook(store, { type: "email.sent", emailId: "em_2" })).toEqual({ _tag: "Pending", reason: "awaiting_binding" })
		expect(await Effect.runPromise(bindTrustedSendResponse(store, { appId: "agt-engine", intentId: issued.intentId, emailId: "em_2", now: TEST_NOW }))).toEqual({ _tag: "Bound" })
		expect(await deliverWebhook(store, { type: "email.sent", emailId: "em_2" })).toMatchObject({ _tag: "Owned", via: "email_binding" })
	})

	test("conflicting token/email mapping quarantines", async () => {
		const { store } = makeMemoryOwnershipStore()
		const a = await intent(store, "agt-engine", "a")
		const b = await intent(store, "qalitycs", "b")
		expect(await deliverWebhook(store, { type: "email.sent", emailId: "em_3", tags: { gw_ct: a.token } })).toMatchObject({ _tag: "Owned" })
		expect(await deliverWebhook(store, { type: "email.delivered", emailId: "em_3", tags: { gw_ct: b.token } })).toEqual({ _tag: "Quarantine", reason: "binding_conflict" })
		expect(await Effect.runPromise(bindTrustedSendResponse(store, { appId: "qalitycs", intentId: b.intentId, emailId: "em_3", now: TEST_NOW }))).toEqual({
			_tag: "Conflict",
			reason: "email_bound_to_other_intent",
		})
	})

	test("spoofed tags do not grant access", async () => {
		const { store } = makeMemoryOwnershipStore()
		const victim = await intent(store, "qalitycs", "v")
		await Effect.runPromise(bindTrustedSendResponse(store, { appId: "qalitycs", intentId: victim.intentId, emailId: "em_victim", now: TEST_NOW }))

		// Arbitrary app_id-style tags are hints only: no authority.
		expect(await deliverWebhook(store, { type: "email.sent", emailId: "em_4", tags: { app_id: "agt-engine" } })).toEqual({ _tag: "Pending", reason: "awaiting_binding" })
		// A guessed/forged token is rejected.
		expect(await deliverWebhook(store, { type: "email.sent", emailId: "em_5", tags: { gw_ct: "gwt_forgedforgedforgedforgedforgedforgedforg" } })).toEqual({
			_tag: "Quarantine",
			reason: "unknown_correlation_token",
		})
		// Another app cannot bind the victim's email through the trusted path with its own intent...
		const attacker = await intent(store, "agt-engine", "x")
		expect(await Effect.runPromise(bindTrustedSendResponse(store, { appId: "agt-engine", intentId: attacker.intentId, emailId: "em_victim", now: TEST_NOW }))).toMatchObject({ _tag: "Conflict" })
		// ...nor with the victim's intent id.
		expect(await Effect.runPromise(bindTrustedSendResponse(store, { appId: "agt-engine", intentId: victim.intentId, emailId: "em_other", now: TEST_NOW }))).toEqual({
			_tag: "Conflict",
			reason: "intent_not_owned_by_app",
		})
		// The victim's events still resolve only to the victim.
		expect(await deliverWebhook(store, { type: "email.delivered", emailId: "em_victim", tags: { app_id: "agt-engine" } })).toEqual({
			_tag: "Owned",
			owners: [{ appId: "qalitycs", environment: "production" }],
			via: "email_binding",
		})
	})

	test("a token issued for another source does not resolve here", async () => {
		const { store } = makeMemoryOwnershipStore()
		const other = await intent(store, "agt-engine", "o", "src_resend_staging")
		expect(await deliverWebhook(store, { type: "email.sent", emailId: "em_6", tags: { gw_ct: other.token } })).toEqual({ _tag: "Quarantine", reason: "token_source_mismatch" })
	})

	test("two webhook ids for the same email resolve to the same single owner (no extra bindings)", async () => {
		const { store, bindings } = makeMemoryOwnershipStore()
		const issued = await intent(store, "agt-engine", "opens")
		for (const svixId of ["msg_open_a", "msg_open_b"]) {
			expect(await deliverWebhook(store, { type: "email.opened", emailId: "em_7", tags: { gw_ct: issued.token }, svixId })).toMatchObject({ _tag: "Owned", via: "correlation_token" })
		}
		expect(bindings.size).toBe(1)
	})

	test("event without email_id or token has no ownership hint", async () => {
		const { store } = makeMemoryOwnershipStore()
		expect(await deliverWebhook(store, { type: "email.failed" })).toEqual({ _tag: "Quarantine", reason: "no_ownership_hint" })
	})
})

describe("WG-015/016 inbound mail resolves only by approved aliases", () => {
	const aliases = [
		{ address: "support@inbound.acme.dev", sourceId: SOURCE, appId: "helpdesk", environment: "production" as const },
		{ address: "billing@inbound.acme.dev", sourceId: SOURCE, appId: "billing", environment: "production" as const },
		{ address: "staging@inbound.acme.dev", sourceId: "src_resend_staging", appId: "helpdesk", environment: "staging" as const },
	]
	const inbound = (to: string[], cc: string[] = []) =>
		normalizeResendEvent(JSON.stringify({ type: "email.received", created_at: "2026-12-21T13:00:00Z", data: { email_id: "in_1", from: "x@y.z", to, cc } }))

	const resolve = (to: string[], cc: string[] = []) => {
		const { store } = makeMemoryOwnershipStore(aliases)
		const normalized = inbound(to, cc)
		if (normalized._tag !== "Supported") throw new Error("expected supported")
		return Effect.runPromise(resolveOwnership(store, issuer, { sourceId: SOURCE, hint: normalized.event.ownership, now: TEST_NOW }))
	}

	test("approved alias resolves to its app (case and display name insensitive)", async () => {
		expect(await resolve(["Support Team <SUPPORT@inbound.acme.dev>"])).toEqual({ _tag: "Owned", owners: [{ appId: "helpdesk", environment: "production" }], via: "inbound_alias" })
	})

	test("each approved alias owner is authorized; nobody else", async () => {
		expect(await resolve(["support@inbound.acme.dev"], ["billing@inbound.acme.dev", "random@inbound.acme.dev"])).toMatchObject({
			_tag: "Owned",
			owners: [
				{ appId: "helpdesk", environment: "production" },
				{ appId: "billing", environment: "production" },
			],
		})
	})

	test("unapproved recipient, or an alias of another source, quarantines", async () => {
		expect(await resolve(["random@inbound.acme.dev"])).toEqual({ _tag: "Quarantine", reason: "unapproved_recipient" })
		expect(await resolve(["staging@inbound.acme.dev"])).toEqual({ _tag: "Quarantine", reason: "unapproved_recipient" })
	})

	test("inbox and account-level families require an explicit grant (no broadcast)", async () => {
		const { store } = makeMemoryOwnershipStore(aliases)
		const domain = normalizeResendEvent(JSON.stringify({ type: "domain.updated", created_at: "2026-12-21T13:00:00Z", data: { id: "d1" } }))
		if (domain._tag !== "Supported") throw new Error("expected supported")
		expect(await Effect.runPromise(resolveOwnership(store, issuer, { sourceId: SOURCE, hint: domain.event.ownership, now: TEST_NOW }))).toEqual({
			_tag: "Quarantine",
			reason: "requires_explicit_grant",
		})
	})
})
