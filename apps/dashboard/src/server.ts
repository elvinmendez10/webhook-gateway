/**
 * WG-041 operations dashboard server.
 *
 * - Binds to loopback only. Reach it through SSH or a private network, never a public tunnel.
 * - Serves the React app (Bun bundles index.html and its TSX).
 * - Forwards only the read-only `dashboard.*` and `system.status` procedures to the private management
 *   listener and attaches the management token server-side: the browser never sees the token, and no
 *   mutating procedure is reachable from the page.
 *
 *   SECRET_MANAGEMENT_API_TOKEN=… MANAGEMENT_URL=http://127.0.0.1:3001 bun run --cwd apps/dashboard start
 */
import index from "./index.html"
import { forward } from "./proxy.ts"

const port = Number(process.env.DASHBOARD_PORT ?? 3002)
const management = process.env.MANAGEMENT_URL ?? "http://127.0.0.1:3001"
// Several tokens may be configured during rotation (space-separated); the first is the current one.
const token = (process.env.SECRET_MANAGEMENT_API_TOKEN ?? "").split(/\s+/).find(Boolean)
if (!token) {
	console.error(JSON.stringify({ level: "error", msg: "SECRET_MANAGEMENT_API_TOKEN is required" }))
	process.exit(1)
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port,
	routes: {
		"/rpc/*": (request) => forward(request, { management, token }),
		"/*": index,
	},
	// Bun's hot-reload dev bundler evaluates TanStack Router's circular modules out of order (the page throws
	// "reading 'replaceRouteChunk'"), so the dashboard always serves the production bundle unless
	// DASHBOARD_DEV=1 explicitly asks for hot reload.
	development: process.env.DASHBOARD_DEV === "1",
})

console.log(JSON.stringify({ level: "info", msg: "dashboard listening", url: `http://127.0.0.1:${server.port}` }))
