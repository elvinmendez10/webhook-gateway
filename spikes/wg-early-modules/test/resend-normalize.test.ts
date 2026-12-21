/**
 * WG-015 acceptance: supported email events normalize predictably, inbound mail resolves only by
 * approved aliases (see ownership tests), and an authenticated unknown type is recorded without delivery.
 */
import { describe, expect, test } from "bun:test"
import { normalizeAddress, normalizeResendEvent, RESEND_EVENT_CATALOG } from "../src/providers/resend/normalize.ts"
import { emailEvent } from "../src/testing/resend-fixtures.ts"

const supported = (raw: string) => {
	const result = normalizeResendEvent(raw)
	if (result._tag !== "Supported") throw new Error(`expected Supported, got ${JSON.stringify(result)}`)
	return result.event
}

describe("WG-015 outbound email events", () => {
	test.each(RESEND_EVENT_CATALOG.outbound_email.map((t) => [t]))("%s normalizes to com.resend.* with an email_id hint", (type) => {
		const event = supported(emailEvent(type))
		expect(event).toMatchObject({
			provider: "resend",
			nativeType: type,
			type: `com.resend.${type}`,
			family: "outbound_email",
			subject: "email/4ef9a417-02e9-4d39-ad75-9611e0fcc33c",
			ownership: { kind: "outbound_email", emailId: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c", tags: { category: "confirm_email" } },
		})
		expect(event.occurredAt.toISOString()).toBe("2026-12-21T12:59:58.000Z")
	})

	test("normalization is predictable: same bytes, same result", () => {
		const raw = emailEvent("email.bounced")
		expect(normalizeResendEvent(raw)).toEqual(normalizeResendEvent(raw))
	})

	test("tags arrive as an object; the array form is normalized too", () => {
		const raw = JSON.parse(emailEvent("email.delivered"))
		raw.data.tags = [{ name: "gw_ct", value: "gwt_abc" }]
		expect(supported(JSON.stringify(raw)).ownership).toMatchObject({ tags: { gw_ct: "gwt_abc" } })
	})

	test("absent email_id stays absent (never coerced into a fake identifier)", () => {
		const raw = JSON.parse(emailEvent("email.failed"))
		delete raw.data.email_id
		const event = supported(JSON.stringify(raw))
		expect(event.subject).toBeUndefined()
		expect(event.ownership).toEqual({ kind: "outbound_email", emailId: undefined, tags: { category: "confirm_email" } })
	})

	test("opened/clicked keep their extra fields in data", () => {
		const raw = JSON.parse(emailEvent("email.clicked"))
		raw.data.click = { link: "https://example.com", timestamp: "2026-12-21T13:00:00Z" }
		expect(supported(JSON.stringify(raw)).data.click).toEqual({ link: "https://example.com", timestamp: "2026-12-21T13:00:00Z" })
	})
})

describe("WG-015 inbound, inbox and resource families", () => {
	test("email.received carries recipients (to, cc, received_for), normalized and de-duplicated", () => {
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
		expect(supported(raw).ownership).toEqual({
			kind: "inbound_email",
			emailId: "a1",
			recipients: ["support@inbound.acme.dev", "billing@inbound.acme.dev"],
		})
	})

	test("inbox events hint by inbox_id", () => {
		const raw = JSON.stringify({ type: "inbox.thread.created", created_at: "2026-12-21T13:00:00Z", data: { inbox_id: "inb_1", source: "api" } })
		expect(supported(raw)).toMatchObject({ family: "inbox", subject: "inbox/inb_1", ownership: { kind: "inbox", inboxId: "inb_1" } })
	})

	test("domain/contact/topic/suppression events hint by resource id and never broadcast", () => {
		const raw = JSON.stringify({ type: "domain.updated", created_at: "2026-12-21T13:00:00Z", data: { id: "dom_1", name: "acme.dev" } })
		expect(supported(raw)).toMatchObject({ family: "domain", subject: "domain/dom_1", ownership: { kind: "resource", resourceType: "domain", resourceId: "dom_1" } })
	})

	test("every documented type is in the catalog (11 email, 3 domain, 4 contact, 2 suppression, 3 topic, 14 inbox)", () => {
		expect(RESEND_EVENT_CATALOG.outbound_email.length + RESEND_EVENT_CATALOG.inbound_email.length).toBe(11)
		expect([RESEND_EVENT_CATALOG.domain, RESEND_EVENT_CATALOG.contact, RESEND_EVENT_CATALOG.suppression, RESEND_EVENT_CATALOG.topic, RESEND_EVENT_CATALOG.inbox].map((a) => a.length)).toEqual([3, 4, 2, 3, 14])
	})
})

describe("WG-015 quarantine", () => {
	test("an authenticated unknown type is quarantined (recorded, not delivered)", () => {
		const raw = JSON.stringify({ type: "email.teleported", created_at: "2026-12-21T13:00:00Z", data: { email_id: "x" } })
		expect(normalizeResendEvent(raw)).toEqual({ _tag: "Quarantined", reason: "unknown_type", nativeType: "email.teleported", paths: [] })
	})

	test("invalid JSON, invalid envelope and invalid data are quarantined with paths only, never values", () => {
		expect(normalizeResendEvent("{not json")).toMatchObject({ _tag: "Quarantined", reason: "invalid_json" })
		expect(normalizeResendEvent(JSON.stringify({ type: "email.sent", data: {} }))).toMatchObject({ reason: "invalid_envelope", paths: ["created_at"] })
		expect(normalizeResendEvent(JSON.stringify({ type: "email.sent", created_at: "not-a-date", data: {} }))).toMatchObject({ reason: "invalid_envelope", paths: ["created_at"] })

		const raw = JSON.parse(emailEvent("email.delivered"))
		raw.data.to = "secret-recipient@private.example"
		const result = normalizeResendEvent(JSON.stringify(raw))
		expect(result).toMatchObject({ _tag: "Quarantined", reason: "invalid_schema", nativeType: "email.delivered", paths: ["data.to"] })
		expect(JSON.stringify(result)).not.toContain("secret-recipient")
	})

	test("invalid UTF-8 bytes are quarantined", () => {
		expect(normalizeResendEvent(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]))).toMatchObject({ _tag: "Quarantined", reason: "invalid_json" })
	})
})

test("normalizeAddress strips display names and lower-cases", () => {
	expect(normalizeAddress("Acme Support <Support@Acme.DEV>")).toBe("support@acme.dev")
	expect(normalizeAddress(" X@Y.io ")).toBe("x@y.io")
})
