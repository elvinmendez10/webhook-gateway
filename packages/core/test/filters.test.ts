/** WG-012 filter evaluator: declarative operators over approved fields only; filters only narrow. */
import { describe, expect, test } from "bun:test"
import type { NormalizedEvent } from "@webhook-gateway/contracts"
import { decodeSubscriptionFilter, matchesSubscription, type SubscriptionFilter } from "../src/filters.ts"

const event = (overrides: Partial<NormalizedEvent> = {}): NormalizedEvent =>
	({
		schemaVersion: 1,
		externalKey: "msg_1",
		provider: "resend",
		sourceId: "00000000-0000-4000-8000-000000000001",
		providerEventType: "email.bounced",
		eventType: "com.resend.email.bounced",
		family: "outbound_email",
		subject: "email/em_1",
		data: { email_id: "em_1", to: ["a@x.dev", "b@y.dev"], bounce: { type: "Permanent" }, tags: { category: "welcome" } },
		hints: [],
		...overrides,
	}) as NormalizedEvent

const ok = (value: unknown) => decodeSubscriptionFilter(value)._tag === "Success"
const filter = (f: Partial<SubscriptionFilter>): SubscriptionFilter => ({ eventTypes: ["*"], where: [], ...f })

describe("subscription filters", () => {
	test("event type allowlist, with * for all types", () => {
		expect(matchesSubscription(filter({ eventTypes: ["com.resend.email.bounced"] }), event())).toBe(true)
		expect(matchesSubscription(filter({ eventTypes: ["com.resend.email.delivered"] }), event())).toBe(false)
		expect(matchesSubscription(filter({}), event())).toBe(true)
	})

	test("eq, in, exists and prefix, all conditions ANDed", () => {
		const f = filter({
			where: [
				{ field: "family", op: "eq", value: "outbound_email" },
				{ field: "data.bounce.type", op: "in", values: ["Permanent", "Transient"] },
				{ field: "data.email_id", op: "exists" },
				{ field: "subject", op: "prefix", value: "email/" },
			],
		})
		expect(matchesSubscription(f, event())).toBe(true)
		expect(matchesSubscription(f, event({ subject: "inbox/x" }))).toBe(false)
	})

	test("arrays match when any element matches; missing values never match", () => {
		expect(matchesSubscription(filter({ where: [{ field: "data.to", op: "eq", value: "b@y.dev" }] }), event())).toBe(true)
		expect(matchesSubscription(filter({ where: [{ field: "data.to", op: "prefix", value: "c@" }] }), event())).toBe(false)
		expect(matchesSubscription(filter({ where: [{ field: "data.missing", op: "exists" }] }), event())).toBe(false)
		expect(matchesSubscription(filter({ where: [{ field: "data.missing", op: "eq", value: "x" }] }), event())).toBe(false)
		expect(matchesSubscription(filter({ where: [{ field: "data.to", op: "exists" }] }), event({ data: { to: [] } }))).toBe(false)
	})

	test("only approved fields and declarative operators are accepted", () => {
		expect(ok({ eventTypes: ["*"], where: [{ field: "data.tags.category", op: "eq", value: "welcome" }] })).toBe(true)
		expect(ok({ eventTypes: ["*"], where: [{ field: "hints", op: "exists" }] })).toBe(false)
		expect(ok({ eventTypes: ["*"], where: [{ field: "data.a.b.c.d", op: "exists" }] })).toBe(false)
		expect(ok({ eventTypes: ["*"], where: [{ field: "data.__proto__", op: "exists" }] })).toBe(true) // reading is own-property-safe below
		expect(ok({ eventTypes: ["*"], where: [{ field: "family", op: "regex", value: ".*" }] })).toBe(false)
		expect(ok({ eventTypes: ["*"], where: [{ field: "family", op: "eq", value: { $where: "1" } }] })).toBe(false)
		expect(ok({ eventTypes: [], where: [] })).toBe(false)
	})

	test("prototype keys never resolve to inherited values", () => {
		expect(matchesSubscription(filter({ where: [{ field: "data.constructor", op: "exists" }] }), event())).toBe(false)
	})
})
