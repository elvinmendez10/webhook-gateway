/**
 * WG-006 private management listener: /rpc (oRPC) and authenticated operational endpoints.
 * Defense in depth on top of binding to a loopback/private address (validated by config):
 *   1. the caller must come from a loopback or private-network address;
 *   2. every non-health route needs the management bearer token (constant-time compare).
 */
import { RPCHandler } from "@orpc/server/fetch"
import { timingSafeEqual } from "node:crypto"
import { Hono } from "hono"
import { accessLog, type LogSink } from "./logging.ts"
import { requestIdMiddleware } from "./request-id.ts"
import type { DashboardQueries } from "@webhook-gateway/db"
import { type ProjectOperations, router } from "./rpc.ts"
import type { ApiEnv, HealthProbes } from "./types.ts"

export interface ManagementAppDeps {
	readonly environment: string
	readonly providers: ReadonlyArray<string>
	readonly publicBaseUrl?: string
	/** Resolves the currently valid management tokens (rotation: several). Never logged. */
	readonly tokens: () => Promise<ReadonlyArray<string>>
	readonly probes: Pick<HealthProbes, "database" | "redis">
	/** Read-only dashboard queries (WG-041); omitted in tests that only exercise authentication. */
	readonly dashboard?: DashboardQueries
	readonly operations?: ProjectOperations
	readonly log?: LogSink
}

const json = (status: number, body: Record<string, unknown>) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

export const isTrustedAddress = (address: string | undefined): boolean => {
	if (!address) return false
	const ip = address.startsWith("::ffff:") ? address.slice(7) : address
	return (
		ip === "::1" ||
		ip.startsWith("127.") ||
		ip.startsWith("10.") ||
		ip.startsWith("192.168.") ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
		/^f[cd][0-9a-f]{2}:/i.test(ip)
	)
}

const tokenMatches = (presented: string, valid: ReadonlyArray<string>) => {
	const given = Buffer.from(presented)
	let ok = false
	for (const token of valid) {
		const expected = Buffer.from(token)
		if (expected.length === given.length && timingSafeEqual(expected, given)) ok = true
	}
	return ok
}

export const makeManagementApp = (deps: ManagementAppDeps) => {
	const app = new Hono<ApiEnv>()
	const rpc = new RPCHandler(router)

	app.use("*", requestIdMiddleware())
	app.use("*", accessLog("management", deps.log))
	app.use("*", async (c, next) => {
		if (!isTrustedAddress(c.env?.remoteAddress)) return json(403, { error: "forbidden" })
		await next()
	})

	app.get("/health/live", () => json(200, { status: "ok" }))
	app.get("/health/ready", async () => {
		const [database, redis] = await Promise.all([deps.probes.database(), deps.probes.redis()])
		const ready = database === "up"
		return json(ready ? 200 : 503, { status: ready ? "ready" : "not_ready", checks: { database }, degraded: { redis } })
	})

	app.use("*", async (c, next) => {
		const header = c.req.header("authorization") ?? ""
		const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : ""
		const valid = presented ? await deps.tokens().catch(() => []) : []
		if (!presented || valid.length === 0 || !tokenMatches(presented, valid)) return json(401, { error: "unauthorized" })
		await next()
	})

	app.all("/rpc/*", async (c) => {
		const { matched, response } = await rpc.handle(c.req.raw, {
			prefix: "/rpc",
			context: {
				environment: deps.environment,
				providers: deps.providers,
				...(deps.publicBaseUrl ? { publicBaseUrl: deps.publicBaseUrl } : {}),
				requestId: c.get("requestId"),
				...(deps.dashboard ? { dashboard: deps.dashboard } : {}),
				...(deps.operations ? { operations: deps.operations } : {}),
			},
		})
		return matched ? response : json(404, { error: "not_found" })
	})

	app.notFound(() => json(404, { error: "not_found" }))
	app.onError(() => json(500, { error: "internal_error" }))
	return app
}
