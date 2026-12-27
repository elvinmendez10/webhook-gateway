/**
 * API composition root (WG-006/013): `bun run --cwd apps/api start` or `bun run dev` at the root.
 * Starts the public ingress listener and the private management listener as separate servers.
 * See gateway.ts for what is built; the Vercel entry (`server.ts` at the root) reuses it with the public listener only.
 */
import { createGateway, StartupError } from "./gateway.ts"
import { sandboxOrigin } from "./sandbox.ts"
import { startListener, startListeners } from "./server.ts"

const fail = (message: string): never => {
	console.error(JSON.stringify({ level: "error", msg: message }))
	process.exit(1)
}

const gateway = await createGateway(process.env).catch((error: unknown) =>
	fail(error instanceof StartupError ? error.message : "API startup failed"),
)
const { config, publicApp, providerCeiling } = gateway

const args = process.argv.slice(2)
if (args.length && args[0] !== "--sandbox-hooks") fail("Unexpected API arguments")
const sandbox = args.length
	? startListener({
			app: sandboxOrigin(publicApp, config.environment, args.slice(1)),
			hostname: "127.0.0.1",
			port: 3099,
			maxRequestBodySize: providerCeiling,
		})
	: undefined
const servers = startListeners({
	public: {
		app: publicApp,
		hostname: config.publicListener.host,
		port: config.publicListener.port,
		maxRequestBodySize: providerCeiling,
	},
	management: {
		app: gateway.makeManagement(),
		hostname: config.managementListener.host,
		port: config.managementListener.port,
		maxRequestBodySize: 1024 * 1024,
	},
})

console.log(
	JSON.stringify({
		level: "info",
		msg: "listening",
		environment: config.environment,
		sandbox: sandbox?.port,
		public: `${config.publicListener.host}:${servers.publicServer.port}`,
		management: `${config.managementListener.host}:${servers.managementServer.port}`,
		providers: gateway.registry.providers,
	}),
)

let stopping = false
const shutdown = async (signal: string) => {
	if (stopping) return
	stopping = true
	console.log(JSON.stringify({ level: "info", msg: "shutting down", signal }))
	await Promise.all([servers.stop(), sandbox?.stop()])
	await gateway.close()
	process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
