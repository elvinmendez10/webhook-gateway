import { describe, expect, test } from "bun:test"
import { forward } from "../src/proxy.ts"

const recorder = () => {
	const calls: Array<{ url: string; method: string; authorization: string | null }> = []
	const fake = (async (input: URL | RequestInfo, init?: RequestInit) => {
		calls.push({ url: String(input), method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization") })
		return new Response(JSON.stringify({ json: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } })
	}) as typeof fetch
	return { calls, fake }
}
const options = (fake: typeof fetch) => ({ management: "http://127.0.0.1:3001", token: "mgmt-token", fetch: fake })
const call = (path: string, init: RequestInit = {}) =>
	new Request(`http://127.0.0.1:3002${path}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" }, ...init })

describe("dashboard proxy", () => {
	test("forwards an allowed read-only procedure and attaches the token server-side", async () => {
		const { calls, fake } = recorder()
		const response = await forward(call("/rpc/dashboard/overview"), options(fake))
		expect(response.status).toBe(200)
		expect(response.headers.get("cache-control")).toBe("no-store")
		expect(calls).toEqual([{ url: "http://127.0.0.1:3001/rpc/dashboard/overview", method: "POST", authorization: "Bearer mgmt-token" }])
	})

	test("anything outside the read-only allowlist never reaches the management API", async () => {
		const { calls, fake } = recorder()
		for (const path of ["/rpc/operations/replay", "/rpc/dashboard/../operations/replay", "/rpc/", "/rpc/dashboard"]) {
			expect((await forward(call(path), options(fake))).status).toBe(404)
		}
		expect(calls).toHaveLength(0)
	})

	test("cross-origin requests, other methods and oversized bodies are refused", async () => {
		const { calls, fake } = recorder()
		expect((await forward(call("/rpc/dashboard/overview", { headers: { origin: "https://evil.example" } }), options(fake))).status).toBe(
			403,
		)
		expect((await forward(call("/rpc/dashboard/overview", { method: "DELETE" }), options(fake))).status).toBe(405)
		expect((await forward(call("/rpc/dashboard/events", { body: "x".repeat(20_000) }), options(fake))).status).toBe(413)
		expect(calls).toHaveLength(0)
	})

	test("a browser-supplied Authorization header is replaced, and an unreachable API is a 502", async () => {
		const { calls, fake } = recorder()
		await forward(call("/rpc/dashboard/sources", { headers: { authorization: "Bearer stolen" } }), options(fake))
		expect(calls[0]?.authorization).toBe("Bearer mgmt-token")
		const down = (async () => {
			throw new Error("ECONNREFUSED")
		}) as unknown as typeof fetch
		expect((await forward(call("/rpc/dashboard/sources"), options(down))).status).toBe(502)
	})
})
