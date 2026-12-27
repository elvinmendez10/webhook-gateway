/**
 * Hosted dashboard entry (Vercel, Bun preset). Built by infra/vercel/build-dashboard.sh into a standalone bundle;
 * the React app is served as static files and this server answers everything else:
 *   - /rpc/*: the same allow-list proxy as the local dashboard, but the management API runs in this process
 *     (management-service.ts) with the least-privilege gateway_dashboard database role;
 *   - any other path: the app shell (client-side routes such as /projects).
 * Access is restricted by Vercel Authentication on the whole project (team members only).
 */
import { StartupError } from "../../api/src/gateway.ts"
import { createManagementService } from "../../api/src/management-service.ts"
import { forward } from "./proxy.ts"

declare const DASHBOARD_INDEX_HTML: string

const log = (level: string, msg: string) => process.stdout.write(`${JSON.stringify({ level, msg })}\n`)

const service = createManagementService(process.env).catch((error: unknown) => {
	log("error", error instanceof StartupError ? error.message : "dashboard startup failed")
	return undefined
})

Bun.serve({
	fetch: async (request) => {
		const url = new URL(request.url)
		if (!url.pathname.startsWith("/rpc/"))
			return new Response(DASHBOARD_INDEX_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
		const ready = await service
		if (!ready) return Response.json({ error: "management_unavailable" }, { status: 503 })
		return forward(request, {
			management: "http://management.internal",
			token: ready.token,
			fetch: (async (input: string | URL | Request, init?: RequestInit) => ready.fetch(new Request(input, init))) as typeof fetch,
		})
	},
})
