import type { MiddlewareHandler } from "hono"
import { requestId } from "hono/request-id"
import type { ApiEnv } from "./types.ts"

/** Incoming ids end up in logs: keep them short and restricted to a safe character set. */
export const SAFE_REQUEST_ID = /^[\w=-]{1,128}$/

const honoRequestId = requestId({ limitLength: 128, generator: () => crypto.randomUUID() })

/**
 * Request ids: a safe incoming X-Request-Id is kept, anything else is replaced by a fresh UUID.
 * The id is echoed on every final response, including raw Responses returned by handlers.
 */
export const requestIdMiddleware = (): MiddlewareHandler<ApiEnv> => async (c, next) => {
	const incoming = c.req.header("x-request-id")
	if (incoming !== undefined && !SAFE_REQUEST_ID.test(incoming)) c.req.raw.headers.delete("x-request-id")
	await honoRequestId(c, next)
	const id = c.get("requestId")
	try {
		c.res.headers.set("x-request-id", id)
	} catch {
		// Immutable headers (e.g. a proxied fetch Response): copy once, then set.
		c.res = new Response(c.res.body, c.res)
		c.res.headers.set("x-request-id", id)
	}
}
