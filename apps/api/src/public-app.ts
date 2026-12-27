/**
 * WG-006 public listener: provider webhook POST paths and minimal health routes ONLY.
 * No JSON parsing middleware runs before verification: the raw bytes go to the ingress pipeline (WG-013).
 * Management routes (/rpc, …) do not exist on this listener.
 */
import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { accessLog } from "./logging.ts"
import { requestIdMiddleware } from "./request-id.ts"
import type { ApiEnv, PublicAppDeps } from "./types.ts"

const ROOT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Webhook Gateway</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#fff;color:#0b0b0b}
@media (prefers-color-scheme:dark){body{background:#141414;color:#f2f2f2}}main{padding:24px;text-align:center}
h1{font-size:22px;margin:0 0 8px}p{margin:0;opacity:.7}.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#2fb344;margin-right:8px}</style></head>
<body><main><h1><span class="dot"></span>Webhook Gateway is running</h1><p>This address only receives signed provider webhooks.</p></main></body></html>`

const json = (status: number, body: Record<string, unknown>) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

export const makePublicApp = (deps: PublicAppDeps) => {
	const app = new Hono<ApiEnv>()

	app.use("*", requestIdMiddleware())
	app.use("*", accessLog("public", deps.log))

	// A person opening the bare domain sees that the service is up, not an error. No internal details.
	app.get("/", () => new Response(ROOT_PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }))

	app.get("/health/live", () => json(200, { status: "ok" }))

	app.get("/health/ready", async () => {
		const [database, payloadStore, redis] = await Promise.all([deps.probes.database(), deps.probes.payloadStore(), deps.probes.redis()])
		const ready = database === "up" && payloadStore === "up"
		// Redis is reported, never required: accepted work is durable in PostgreSQL (spec invariant 1).
		return json(ready ? 200 : 503, { status: ready ? "ready" : "not_ready", checks: { database, payloadStore }, degraded: { redis } })
	})

	// Reserve capacity before buffering even a chunked body. A busy audio source must
	// not consume the independent email budget. This is per process, across all source IDs.
	const reservations = new Map<string, number>()
	app.post("/hooks/:provider/:sourceId", async (c, next) => {
		const adapter = deps.registry.get(c.req.param("provider"))
		if (adapter._tag === "None") return json(404, { error: "not_found" })
		// Bounded read per provider, counting actual bytes (also without Content-Length).
		const { provider, maxBodyBytes } = adapter.value
		const active = reservations.get(provider) ?? 0
		const slots = Math.max(1, Math.min(64, Math.floor((128 * 1024 * 1024) / maxBodyBytes)))
		if (active >= slots) {
			c.header("retry-after", "1")
			return c.json({ error: "overloaded" }, 503)
		}
		reservations.set(provider, active + 1)
		try {
			return await bodyLimit({ maxSize: maxBodyBytes, onError: () => json(413, { error: "payload_too_large" }) })(c, next)
		} finally {
			reservations.set(provider, (reservations.get(provider) ?? 1) - 1)
		}
	})

	app.post("/hooks/:provider/:sourceId", async (c) => {
		const body = new Uint8Array(await c.req.arrayBuffer())
		return deps.ingress({
			provider: c.req.param("provider"),
			sourcePublicId: c.req.param("sourceId"),
			requestId: c.get("requestId"),
			headers: c.req.raw.headers,
			body,
			receivedAt: new Date(),
		})
	})

	if (deps.appApi) {
		const appApi = deps.appApi
		app.all("/v1/*", (c) => {
			const url = new URL(c.req.url)
			url.pathname = url.pathname.slice(3)
			return appApi.fetch(new Request(url.toString(), c.req.raw))
		})
	}

	app.notFound(() => json(404, { error: "not_found" }))
	app.onError(() => json(500, { error: "internal_error" }))
	return app
}
