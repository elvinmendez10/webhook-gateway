/** Read-only forwarding of oRPC calls from the dashboard page to the private management listener. */

/** Read-only procedures the page may call. */
export const ALLOWED_PROCEDURES = new Set([
	"/rpc/system/status",
	"/rpc/dashboard/overview",
	"/rpc/dashboard/projects",
	"/rpc/dashboard/sources",
	"/rpc/dashboard/events",
	"/rpc/dashboard/deliveries",
	"/rpc/dashboard/attempts",
	"/rpc/dashboard/audit",
	"/rpc/projects/secretStatus",
])

/**
 * The only audited mutation the page may call ("Connect project"). It must be a same-origin POST that carries
 * the dashboard header: a page on another origin cannot add that header without a CORS preflight, which this
 * server never approves. Replay, revoke and other mutations stay CLI/management-API only.
 */
export const MUTATIONS = new Set(["/rpc/projects/connect"])
export const DASHBOARD_HEADER = "x-gateway-dashboard"

const MAX_BODY_BYTES = 16 * 1024

export const forward = async (
	request: Request,
	options: { readonly management: string; readonly token: string; readonly fetch?: typeof fetch },
): Promise<Response> => {
	const url = new URL(request.url)
	const mutation = MUTATIONS.has(url.pathname)
	if (!ALLOWED_PROCEDURES.has(url.pathname) && !mutation) return Response.json({ error: "not_found" }, { status: 404 })
	if (
		mutation &&
		(request.method !== "POST" || request.headers.get(DASHBOARD_HEADER) !== "1" || request.headers.get("origin") !== url.origin)
	)
		return Response.json({ error: "forbidden" }, { status: 403 })
	if (request.method !== "POST" && request.method !== "GET") return Response.json({ error: "method_not_allowed" }, { status: 405 })
	// Same-origin only: a page on another origin cannot drive the dashboard's token.
	const origin = request.headers.get("origin")
	if (origin !== null && origin !== url.origin) return Response.json({ error: "forbidden" }, { status: 403 })
	const body = request.method === "POST" ? await request.arrayBuffer() : undefined
	if (body && body.byteLength > MAX_BODY_BYTES) return Response.json({ error: "too_large" }, { status: 413 })
	const target = new URL(url.pathname + url.search, options.management)
	const upstream = await (options.fetch ?? fetch)(target, {
		method: request.method,
		headers: {
			authorization: `Bearer ${options.token}`,
			"content-type": request.headers.get("content-type") ?? "application/json",
		},
		...(body ? { body } : {}),
		redirect: "manual",
	}).catch(() => undefined)
	if (!upstream) return Response.json({ error: "management_unavailable" }, { status: 502 })
	return new Response(upstream.body, {
		status: upstream.status,
		headers: { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" },
	})
}
