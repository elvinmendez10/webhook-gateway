/**
 * WG-015 acceptance: supported email events normalize predictably, inbound mail resolves only by
 * approved aliases (see ownership-e2e), and an authenticated unknown type is recorded without delivery.
 */
import { describe, expect, test } from "bun:test"
import { emailEvent } from "@webhook-gateway/testing"
import { normalizeAddress, parseResendEvent, RESEND_EVENT_CATALOG } from "../src/normalize.ts"

const supported = (raw: string) => {
	const result = parseResendEvent(raw)
	if (result._tag !== "Supported") throw new Error(`expected Supported, got ${JSON.stringify(result)}`)
	return result.event
}
const EMAIL_ID = "4ef9a417-02e9-4d39-ad75-9611e0fcc33c"

describe("outbound email events", () => {
	test.each(RESEND_EVENT_CATALOG.outbound_email.map((t) => [t]))("%s normalizes to com.resend.* with an email resource hint", (type) => {
		const event = supported(emailEvent(type))
		expect(event).toMatchObject({
			nativeType: type,
			eventType: `com.resend.${type}`,
			family: "outbound_email",
			subject: `email/${EMAIL_ID}`,
			hints: [{ kind: "provider_resource", resourceKind: "email", externalId: EMAIL_ID }],
		})
		expect(event.occurredAt.toISOString()).toBe("2026-12-21T12:59:58.000Z")
	})

	test("normalization is predictable: same bytes, same result", () => {
		const raw = emailEvent("email.bounced")
		expect(parseResendEvent(raw)).toEqual(parseResendEvent(raw))
	})

	test("the gw_ct tag becomes a correlation_token hint (object or array tag form); other tags are not hints", () => {
		const raw = JSON.parse(emailEvent("email.delivered"))
		raw.data.tags = { gw_ct: "gwt_abc", app_id: "agt-engine" }
		expect(supported(JSON.stringify(raw)).hints).toEqual([
			{ kind: "correlation_token", token: "gwt_abc" },
			{ kind: "provider_resource", resourceKind: "email", externalId: EMAIL_ID },
		])
		raw.data.tags = [{ name: "gw_ct", value: "gwt_xyz" }]
		expect(supported(JSON.stringify(raw)).hints[0]).toEqual({ kind: "correlation_token", token: "gwt_xyz" })
	})

	test("absent email_id stays absent (never coerced into a fake identifier)", () => {
		const raw = JSON.parse(emailEvent("email.failed"))
		delete raw.data.email_id
		const event = supported(JSON.stringify(raw))
		expect(event.subject).toBeUndefined()
		expect(event.hints).toEqual([])
	})

	test("opened/clicked keep their extra fields in data", () => {
		const raw = JSON.parse(emailEvent("email.clicked"))
		raw.data.click = { link: "https://example.com", timestamp: "2026-12-21T13:00:00Z" }
		expect(supported(JSON.stringify(raw)).data.click).toEqual({ link: "https://example.com", timestamp: "2026-12-21T13:00:00Z" })
	})
})

describe("inbound, inbox and resource families", () => {
	test("email.received hints recipients (to, cc, received_for), normalized and de-duplicated", () => {
		const raw = JSON.stringify({
			type: "email.received",
			created_at: "2026-12-21T13:00:00.000Z",
			data: {
				email_id: "a1",
				from: "someone@example.org",
				to: ["Support <Support@Inbound.Acme.dev>"],
				cc: ["billing@inbound.acme.dev"],
				received_for: ["support@inbound.acme.dev"],
				subject: "Help",
				attachments: [],
			},
		})
		expect(supported(raw).hints).toEqual([{ kind: "recipient_alias", addresses: ["support@inbound.acme.dev", "billing@inbound.acme.dev"] }])
	})

	test("inbox events hint by inbox_id", () => {
		const raw = JSON.stringify({
			type: "inbox.thread.created",
			created_at: "2026-12-21T13:00:00Z",
			data: { inbox_id: "inb_1", source: "api" },
		})
		expect(supported(raw)).toMatchObject({
			family: "inbox",
			subject: "inbox/inb_1",
			hints: [{ kind: "provider_resource", resourceKind: "inbox", externalId: "inb_1" }],
		})
	})

	test("domain/contact/topic/suppression events hint by resource id; without an id they are account-level", () => {
		const domain = JSON.stringify({ type: "domain.updated", created_at: "2026-12-21T13:00:00Z", data: { id: "dom_1", name: "acme.dev" } })
		expect(supported(domain)).toMatchObject({
			family: "domain",
			subject: "domain/dom_1",
			hints: [{ kind: "provider_resource", resourceKind: "domain", externalId: "dom_1" }],
		})
		const suppression = JSON.stringify({ type: "suppression.added", created_at: "2026-12-21T13:00:00Z", data: { email: "x@y.z" } })
		expect(supported(suppression).hints).toEqual([{ kind: "account" }])
	})

	test("every documented type is in the catalog (11 email, 3 domain, 4 contact, 2 suppression, 3 topic, 14 inbox)", () => {
		expect(RESEND_EVENT_CATALOG.outbound_email.length + RESEND_EVENT_CATALOG.inbound_email.length).toBe(11)
		expect(
			[
				RESEND_EVENT_CATALOG.domain,
				RESEND_EVENT_CATALOG.contact,
				RESEND_EVENT_CATALOG.suppression,
				RESEND_EVENT_CATALOG.topic,
				RESEND_EVENT_CATALOG.inbox,
			].map((a) => a.length),
		).toEqual([3, 4, 2, 3, 14])
	})
})

describe("quarantine", () => {
	test("an authenticated unknown type is quarantined (recorded, not delivered)", () => {
		const raw = JSON.stringify({ type: "email.teleported", created_at: "2026-12-21T13:00:00Z", data: { email_id: "x" } })
		expect(parseResendEvent(raw)).toEqual({ _tag: "Quarantined", reason: "unknown_type", nativeType: "email.teleported", paths: [] })
	})

	test("invalid JSON, envelope and data are quarantined with paths only, never values", () => {
		expect(parseResendEvent("{not json")).toMatchObject({ _tag: "Quarantined", reason: "invalid_json" })
		expect(parseResendEvent(JSON.stringify({ type: "email.sent", data: {} }))).toMatchObject({
			reason: "invalid_envelope",
			paths: ["created_at"],
		})
		expect(parseResendEvent(JSON.stringify({ type: "email.sent", created_at: "not-a-date", data: {} }))).toMatchObject({
			reason: "invalid_envelope",
			paths: ["created_at"],
		})
		const raw = JSON.parse(emailEvent("email.delivered"))
		raw.data.to = "secret-recipient@private.example"
		const result = parseResendEvent(JSON.stringify(raw))
		expect(result).toMatchObject({ _tag: "Quarantined", reason: "invalid_schema", nativeType: "email.delivered", paths: ["data.to"] })
		expect(JSON.stringify(result)).not.toContain("secret-recipient")
	})

	test("invalid UTF-8 bytes are quarantined", () => {
		expect(parseResendEvent(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]))).toMatchObject({ _tag: "Quarantined", reason: "invalid_json" })
	})
})

test("normalizeAddress strips display names and lower-cases", () => {
	expect(normalizeAddress("Acme Support <Support@Acme.DEV>")).toBe("support@acme.dev")
	expect(normalizeAddress(" X@Y.io ")).toBe("x@y.io")
})
