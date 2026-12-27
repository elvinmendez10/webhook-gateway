import { describe, expect, test } from "bun:test"
import { compactTypes, errorText, pageOf, percent } from "../src/ui.tsx"

describe("dashboard formatting", () => {
	test("delivery error codes read like the design", () => {
		expect(errorText("http_410")).toBe("410 Gone")
		expect(errorText("http_503")).toBe("503 Service Unavailable")
		expect(errorText("http_418")).toBe("418")
		expect(errorText("retry_budget_exhausted")).toBe("Retry budget exhausted")
	})
	test("shares keep tiny values visible and whole values round", () => {
		expect(percent(4761, 4793)).toBe("99.3%")
		expect(percent(1, 9349)).toBe("<0.1%")
		expect(percent(8, 8)).toBe("100%")
		expect(percent(0, 0)).toBe("—")
	})
	test("event types collapse to a shared prefix", () => {
		expect(compactTypes(["com.resend.email.sent", "com.resend.email.delivered"])).toBe("com.resend.email.{sent, delivered}")
		expect(compactTypes(["*"])).toBe("* (all event types)")
	})
	test("pages clamp to the available rows", () => {
		const rows = Array.from({ length: 23 }, (_, i) => i)
		expect(pageOf(rows, 3)).toMatchObject({ pages: 3, current: 3, start: 20, slice: [20, 21, 22] })
		expect(pageOf(rows, 99).current).toBe(3)
		expect(pageOf([], 1)).toMatchObject({ pages: 1, current: 1, slice: [] })
	})
})
