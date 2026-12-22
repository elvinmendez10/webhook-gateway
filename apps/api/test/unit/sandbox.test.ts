import { expect, test } from "bun:test"
import { checkSandbox } from "../../scripts/check-sandbox.ts"
import { Hono } from "hono"
import { sandboxOrigin } from "../../src/sandbox.ts"
import { startListener } from "../../src/server.ts"
import type { ApiEnv } from "../../src/types.ts"

const ids = ["src_aaaaaaaaaaaaaaaa", "src_bbbbbbbbbbbbbbbb"] as const
const app = new Hono<ApiEnv>().all("*", () => new Response("upstream", { status: 200 }))
test("sandbox refuses invalid configuration", () => {
	for (const args of [[], [ids[0]], ["*", ids[1]], [ids[0], ids[0]], [...ids, ids[0]]])
		expect(() => sandboxOrigin(app, "development", args)).toThrow()
	expect(() => sandboxOrigin(app, "production", ids)).toThrow()
})
test("loopback tunnel accepts only two exact webhook POST routes", async () => {
	const server = startListener({ app: sandboxOrigin(app, "development", ids), hostname: "127.0.0.1", port: 0, maxRequestBodySize: 1024 })
	try {
		const url = "http://127.0.0.1:" + server.port
		const resend = "/hooks/resend/" + ids[0]
		const eleven = "/hooks/elevenlabs/" + ids[1]
		const post = (path: string) => fetch(url + path, { method: "POST" })
		expect((await post(resend)).status).toBe(200)
		expect((await post(eleven)).status).toBe(200)
		expect((await fetch(url + resend)).status).toBe(404)
		await Promise.all(
			[
				"/",
				"/health/ready",
				"/rpc/system/status",
				"/v1/send-intents",
				"/hooks/resend/" + ids[1],
				eleven + "/extra",
				"/hooks/elevenlabs/" + ids[0],
				"/5432",
				"/6379",
			].map(async (path) => {
				expect((await post(path)).status).toBe(404)
			}),
		)
	} finally {
		await server.stop(true)
	}
})

const base = "https://example.test"
test("tunnel check verifies both unsigned routes after registration", async () => {
	const secured = new Hono<ApiEnv>().post("*", () => new Response(null, { status: 401 }))
	const sandbox = sandboxOrigin(secured, "development", ids)
	await checkSandbox([base, ...ids, "--registered"], async (url, init) => sandbox.request(url, init))
	await expect(checkSandbox([base, ...ids, "--registered"], async () => new Response(null, { status: 404 }))).rejects.toThrow(
		"expected 401",
	)
})
test("tunnel check detects GET-only health exposure and rejects redirects", async () => {
	for (const status of [200, 302]) {
		await expect(
			checkSandbox([base, ...ids], async (url, init) => {
				expect(init.redirect).toBe("manual")
				return new Response(null, { status: init.method === "GET" && url.endsWith("/health/ready") ? status : 404 })
			}),
		).rejects.toThrow("GET /health/ready")
	}
})
test("tunnel check rejects unsafe origins and duplicate IDs before sending", async () => {
	for (const origin of ["http://example.test", base + "/path", "https://user@example.test"])
		await expect(checkSandbox([origin, ...ids])).rejects.toThrow("bare HTTPS")
	await expect(checkSandbox([base, ids[0], ids[0]])).rejects.toThrow("Expected HTTPS")
})
