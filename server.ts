/**
 * Vercel entry (Bun framework preset, `bunVersion` in vercel.json): the PUBLIC listener only, i.e. provider
 * webhooks (/hooks/*), the app API (/v1/*) and health. The management API and dashboard are never deployed here;
 * operators run them locally against the production database (docs/runbooks/deploy-vercel.md).
 *
 * Bun.serve is called synchronously at startup (Vercel detects the server from that call). The gateway is built
 * once per instance; until it is ready, or if it cannot start, requests get 503 and providers retry.
 */
import { createGateway, StartupError } from "./apps/api/src/gateway.ts"

const log = (level: string, msg: string) => process.stdout.write(`${JSON.stringify({ level, msg })}\n`)

const gateway = createGateway(process.env).catch((error: unknown) => {
	log("error", error instanceof StartupError ? error.message : "API startup failed")
	return undefined
})

Bun.serve({
	// Vercel enforces its own request size limit before this; the routes apply each provider's limit.
	maxRequestBodySize: 128 * 1024 * 1024,
	fetch: async (request, server) => {
		const ready = await gateway
		if (!ready) return Response.json({ error: "temporarily_unavailable" }, { status: 503 })
		return ready.publicApp.fetch(request, { remoteAddress: server.requestIP(request)?.address })
	},
})
