/**
 * WG-016 / WG-011 rules on provider-agnostic hints, with pure fake repositories and no network (WG-004).
 * The end-to-end version (signed Resend webhook → verify → normalize → resolve) lives in
 * packages/providers/resend/test/ownership-e2e.test.ts.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { OwnershipHint } from "@webhook-gateway/contracts"
import { bindTrustedSendResponse, createSendIntent, makeTokenIssuer, resolveOwnership } from "../src/ownership.ts"
import { makeMemoryOwnershipStore, sequentialUuid } from "../src/testing.ts"

const ACCOUNT = "acct-prod"
const NOW = new Date("2026-12-21T13:00:00.000Z")
const issuer = await Effect.runPromise(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32))))
const newIntentId = sequentialUuid()

type Store = ReturnType<typeof makeMemoryOwnershipStore>["store"]
const intent = (store: Store, appId: string, key: string, accountId = ACCOUNT) =>
	Effect.runPromise(
		createSendIntent(store, issuer, { appId, environment: "production", accountId, idempotencyKey: key, now: NOW, newIntentId }),
	)
const resolve = (store: Store, hints: ReadonlyArray<OwnershipHint>, accountId = ACCOUNT) =>
	Effect.runPromise(resolveOwnership(store, issuer, { accountId, hints, now: NOW }))
const email = (id: string): OwnershipHint => ({ kind: "provider_resource", resourceKind: "email", externalId: id })
const token = (value: string): OwnershipHint => ({ kind: "correlation_token", token: value })
const alias = (addresses: string[]): OwnershipHint => ({ kind: "recipient_alias", addresses })
const bind = (store: Store, appId: string, intentId: string, emailId: string) =>
	Effect.runPromise(bindTrustedSendResponse(store, { appId, intentId, resourceKind: "email", externalId: emailId, now: NOW }))

describe("send intents", () => {
	test("duplicate intent returns the existing identity and the same token", async () => {
		const { store, intents } = makeMemoryOwnershipStore()
		const first = await intent(store, "agt-engine", "order-123")
		const second = await intent(store, "agt-engine", "order-123")
		expect(first.created).toBe(true)
		expect(second).toEqual({ ...first, created: false })
		expect(intents.size).toBe(1)
		expect(first.token).toMatch(/^gwt_[A-Za-z0-9_-]{43}$/)
	})

	test("same idempotency key in another app is a different intent; only digests are stored", async () => {
		const { store, intents } = makeMemoryOwnershipStore()
		const a = await intent(store, "agt-engine", "k1")
		const b = await intent(store, "qalitycs", "k1")
		expect(a.intentId).not.toBe(b.intentId)
		expect(a.token).not.toBe(b.token)
		expect(JSON.stringify([...intents.values()])).not.toContain(a.token)
	})
})

describe("resolution", () => {
	test("event before send response: routed via token, send response then binds idempotently", async () => {
		const { store, bindings } = makeMemoryOwnershipStore()
		const issued = await intent(store, "agt-engine", "welcome-42")
		expect(await resolve(store, [token(issued.token), email("em_1")])).toEqual({
			_tag: "Owned",
			owners: [{ appId: "agt-engine", environment: "production" }],
			via: "correlation_token",
		})
		expect(await bind(store, "agt-engine", issued.intentId, "em_1")).toEqual({ _tag: "AlreadyBound" })
		expect(bindings.size).toBe(1)
		expect(await resolve(store, [email("em_1")])).toMatchObject({ _tag: "Owned", via: "resource_binding" })
	})

	test("untagged event before binding is pending, then resolves once bound", async () => {
		const { store } = makeMemoryOwnershipStore()
		const issued = await intent(store, "agt-engine", "p1")
		expect(await resolve(store, [email("em_2")])).toEqual({ _tag: "Pending", reason: "awaiting_binding" })
		expect(await bind(store, "agt-engine", issued.intentId, "em_2")).toEqual({ _tag: "Bound" })
		expect(await resolve(store, [email("em_2")])).toMatchObject({ _tag: "Owned", via: "resource_binding" })
	})

	test("conflicting token/resource mapping quarantines", async () => {
		const { store } = makeMemoryOwnershipStore()
		const a = await intent(store, "agt-engine", "a")
		const b = await intent(store, "qalitycs", "b")
		expect(await resolve(store, [token(a.token), email("em_3")])).toMatchObject({ _tag: "Owned" })
		expect(await resolve(store, [token(b.token), email("em_3")])).toEqual({ _tag: "Quarantine", reason: "binding_conflict" })
		expect(await bind(store, "qalitycs", b.intentId, "em_3")).toEqual({ _tag: "Conflict", reason: "resource_bound_to_other_owner" })
	})

	test("forged tokens, foreign tokens and borrowed intents grant nothing", async () => {
		const { store } = makeMemoryOwnershipStore()
		const victim = await intent(store, "qalitycs", "v")
		await bind(store, "qalitycs", victim.intentId, "em_victim")
		expect(await resolve(store, [token("gwt_forgedforgedforgedforgedforgedforgedforg"), email("em_5")])).toEqual({
			_tag: "Quarantine",
			reason: "unknown_correlation_token",
		})
		const other = await intent(store, "agt-engine", "o", "acct-staging")
		expect(await resolve(store, [token(other.token)])).toEqual({ _tag: "Quarantine", reason: "token_account_mismatch" })
		expect(await bind(store, "agt-engine", victim.intentId, "em_other")).toEqual({ _tag: "Conflict", reason: "intent_not_owned_by_app" })
		expect(await resolve(store, [email("em_victim")])).toEqual({
			_tag: "Owned",
			owners: [{ appId: "qalitycs", environment: "production" }],
			via: "resource_binding",
		})
	})

	test("non-deferred resources and account events need an explicit grant; no hints means no owner", async () => {
		const { store } = makeMemoryOwnershipStore()
		expect(await resolve(store, [{ kind: "provider_resource", resourceKind: "domain", externalId: "d1" }])).toEqual({
			_tag: "Quarantine",
			reason: "requires_explicit_grant",
		})
		expect(await resolve(store, [{ kind: "account" }])).toEqual({ _tag: "Quarantine", reason: "requires_explicit_grant" })
		expect(await resolve(store, [])).toEqual({ _tag: "Quarantine", reason: "no_ownership_hint" })
	})

	test("inbound recipients resolve only through approved aliases of the same account", async () => {
		const { store } = makeMemoryOwnershipStore([
			{ address: "support@inbound.acme.dev", accountId: ACCOUNT, appId: "helpdesk", environment: "production" },
			{ address: "billing@inbound.acme.dev", accountId: ACCOUNT, appId: "billing", environment: "production" },
			{ address: "staging@inbound.acme.dev", accountId: "acct-staging", appId: "helpdesk", environment: "staging" },
		])
		expect(
			await resolve(store, [alias(["support@inbound.acme.dev", "billing@inbound.acme.dev", "random@inbound.acme.dev"])]),
		).toMatchObject({
			_tag: "Owned",
			owners: [
				{ appId: "helpdesk", environment: "production" },
				{ appId: "billing", environment: "production" },
			],
			via: "inbound_alias",
		})
		expect(await resolve(store, [alias(["random@inbound.acme.dev"])])).toEqual({ _tag: "Quarantine", reason: "unapproved_recipient" })
		expect(await resolve(store, [alias(["staging@inbound.acme.dev"])])).toEqual({ _tag: "Quarantine", reason: "unapproved_recipient" })
	})
})
