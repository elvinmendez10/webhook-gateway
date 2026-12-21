/**
 * Structured, redacted access logs (WG-006). One JSON line per request with method, matched route,
 * status, duration, listener and request id. Never headers, bodies, query strings or secrets.
 */
import type { MiddlewareHandler } from "hono"
import { routePath } from "hono/route"
import type { ApiEnv } from "./types.ts"

export type LogSink = (line: string) => void

const stdoutSink: LogSink = (line) => process.stdout.write(`${line}\n`)

export const accessLog =
	(listener: "public" | "management", sink: LogSink = stdoutSink): MiddlewareHandler<ApiEnv> =>
	async (c, next) => {
		const started = performance.now()
		await next()
		sink(
			JSON.stringify({
				level: c.res.status >= 500 ? "error" : "info",
				msg: "request",
				listener,
				requestId: c.get("requestId"),
				method: c.req.method,
				// The route template (e.g. /hooks/:provider/:sourceId), not the concrete URL with its query.
				route: routePath(c, -1),
				status: c.res.status,
				durationMs: Math.round(performance.now() - started),
			}),
		)
	}
