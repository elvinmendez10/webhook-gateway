import { expect, test } from "bun:test"
import { inventory, compareBaseline } from "../scripts/inventory.ts"

const hook = {
	id: "pilot",
	endpoint: "https://user:private@example.org/path-secret?token=hidden",
	status: "enabled",
	events: ["email.sent"],
	signing_secret: "private",
}
const page = (data: unknown[], has_more = false) => Response.json({ object: "list", data, has_more })
test("inventory follows cursors and compares only enabled event selections without exposing secrets", async () => {
	const urls: string[] = []
	const report = await inventory("private", "pilot", async (url, init) => {
		urls.push(url.href)
		expect(init.method).toBe("GET")
		expect(init.redirect).toBe("error")
		expect(init.headers).toEqual({ authorization: "Bearer private" })
		return urls.length === 1
			? page([hook], true)
			: page([
					{ ...hook, id: "other", events: ["email.sent", "email.clicked", "future.type"] },
					{ ...hook, id: "paused", status: "disabled", events: ["email.failed"] },
				])
	})
	expect(urls).toEqual(["https://api.resend.com/webhooks", "https://api.resend.com/webhooks?after=pilot"])
	expect(report).toMatchObject({
		total: 3,
		enabled: 2,
		disabled: 1,
		missingGatewayEvents: ["email.clicked", "future.type"],
		unknownEvents: ["future.type"],
	})
	expect(JSON.stringify(report)).not.toMatch(/private|path-secret|hidden|signing_secret/)
})
test("inventory rejects incomplete pages, repeated registrations and invalid gateway selections", async () => {
	await expect(inventory("key", undefined, async () => page([], true))).rejects.toThrow("Incomplete")
	await expect(inventory("key", undefined, async () => page([hook], true))).rejects.toThrow("repeated")
	await expect(inventory("key", "pilot", async () => page([{ ...hook, status: "disabled" }]))).rejects.toThrow("disabled")
	await expect(inventory("key", "missing", async () => page([hook]))).rejects.toThrow("missing")
})
test("inventory never echoes provider error bodies or malformed responses", async () => {
	await expect(inventory("key", undefined, async () => new Response("secret", { status: 403 }))).rejects.toThrow(
		/^Resend inventory returned HTTP 403$/,
	)
	await expect(inventory("key", undefined, async () => Response.json({ data: [hook] }))).rejects.toThrow(/^Incomplete webhook list$/)
})

test("retiring a registration cannot hide a missing event or conflate disabled and removed endpoints", async () => {
	const report = await inventory("key", "pilot", async () => page([hook, { ...hook, id: "legacy", status: "disabled" }]))
	const before = {
		registrations: [
			hook,
			{ ...hook, id: "legacy", events: ["email.clicked"] },
			{ ...hook, id: "gone", status: "disabled", events: ["email.failed"] },
		],
	}
	expect(report.missingGatewayEvents).toEqual([])
	expect(compareBaseline(before, report)).toEqual({
		registrationsRemovedNet: 1,
		enabledReduction: 1,
		missingBaselineEvents: ["email.clicked"],
	})
	expect(() => compareBaseline({ registrations: [hook, hook] }, report)).toThrow("Invalid inventory baseline")
})
