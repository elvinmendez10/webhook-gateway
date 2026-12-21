/**
 * Starts the two listeners as separate Bun servers with separate route tables (WG-006).
 * The caller's address is passed to Hono as a binding (used by the management network guard).
 */
import type { Hono } from "hono"
import type { ApiEnv } from "./types.ts"

export interface ListenerSpec {
	readonly app: Hono<ApiEnv>
	readonly hostname: string
	readonly port: number
	/** Hard ceiling enforced by Bun before Hono sees the request. Provider limits are applied per route. */
	readonly maxRequestBodySize: number
}

export const startListener = (spec: ListenerSpec) =>
	Bun.serve({
		hostname: spec.hostname,
		port: spec.port,
		maxRequestBodySize: spec.maxRequestBodySize,
		fetch: (request, server) => spec.app.fetch(request, { remoteAddress: server.requestIP(request)?.address }),
	})

export const startListeners = (listeners: { readonly public: ListenerSpec; readonly management: ListenerSpec }) => {
	const publicServer = startListener(listeners.public)
	const managementServer = startListener(listeners.management)
	return {
		publicServer,
		managementServer,
		stop: async () => {
			await Promise.all([publicServer.stop(), managementServer.stop()])
		},
	}
}
