/**
 * oRPC management router (WG-006 mount; procedures grow in WG-031..033).
 * Context is built per request AFTER authentication, so procedures never see unauthenticated calls.
 */
import { os } from "@orpc/server"

export interface RpcContext {
	readonly environment: string
	readonly providers: ReadonlyArray<string>
	readonly requestId: string
}

const base = os.$context<RpcContext>()

export const router = {
	system: {
		status: base.handler(({ context }) => ({
			service: "webhook-gateway",
			environment: context.environment,
			providers: context.providers,
		})),
	},
}

export type Router = typeof router
