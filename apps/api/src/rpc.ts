/**
 * oRPC management router (WG-006 mount; procedures grow in WG-031..033).
 * Context is built per request AFTER authentication, so procedures never see unauthenticated calls.
 *
 * `dashboard.*` (WG-041): read-only operational views. Metadata only (ids, states, counts, timestamps, error
 * codes); never payloads, delivery bodies or secret values. Inputs are validated before any query runs.
 */
import { ORPCError, os } from "@orpc/server"
import { Effect } from "effect"
import type { DashboardQueries } from "@webhook-gateway/db"

export interface RpcContext {
	readonly environment: string
	readonly providers: ReadonlyArray<string>
	readonly requestId: string
	/** Present when the management listener has database access (always in production). */
	readonly dashboard?: DashboardQueries
}

const base = os.$context<RpcContext>()

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ROUTING_STATES = new Set(["pending", "routed", "ignored", "unresolved", "quarantined"])
const DELIVERY_STATES = new Set(["pending", "processing", "retrying", "delivered", "dead_letter", "cancelled"])
const PROVIDER = /^[a-z][a-z0-9-]{1,31}$/

const record = (input: unknown): Record<string, unknown> =>
	typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
const optional = (value: unknown, valid: (v: string) => boolean, field: string): string | undefined => {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value !== "string" || !valid(value)) throw new ORPCError("BAD_REQUEST", { message: `invalid ${field}` })
	return value
}

const run = async <A>(context: RpcContext, pick: (q: DashboardQueries) => Effect.Effect<A, unknown>): Promise<A> => {
	if (!context.dashboard) throw new ORPCError("SERVICE_UNAVAILABLE", { message: "dashboard unavailable" })
	const result = await Effect.runPromise(Effect.result(pick(context.dashboard)))
	if (result._tag === "Failure") throw new ORPCError("SERVICE_UNAVAILABLE", { message: "database unavailable" })
	return result.success
}

export const router = {
	system: {
		status: base.handler(({ context }) => ({
			service: "webhook-gateway",
			environment: context.environment,
			providers: context.providers,
		})),
	},
	dashboard: {
		overview: base.handler(({ context }) => run(context, (q) => q.overview())),
		projects: base.handler(({ context }) => run(context, (q) => q.projects())),
		sources: base.handler(({ context }) => run(context, (q) => q.sources())),
		events: base.handler(({ context, input }) => {
			const i = record(input)
			const filter = {
				...(optional(i.state, (v) => ROUTING_STATES.has(v), "state") ? { state: i.state as string } : {}),
				...(optional(i.provider, (v) => PROVIDER.test(v), "provider") ? { provider: i.provider as string } : {}),
			}
			return run(context, (q) => q.events(filter))
		}),
		deliveries: base.handler(({ context, input }) => {
			const i = record(input)
			const filter = {
				...(optional(i.state, (v) => DELIVERY_STATES.has(v), "state") ? { state: i.state as string } : {}),
				...(optional(i.appId, (v) => UUID.test(v), "appId") ? { appId: i.appId as string } : {}),
			}
			return run(context, (q) => q.deliveries(filter))
		}),
		attempts: base.handler(({ context, input }) => {
			const deliveryId = optional(record(input).deliveryId, (v) => UUID.test(v), "deliveryId")
			if (!deliveryId) throw new ORPCError("BAD_REQUEST", { message: "invalid deliveryId" })
			return run(context, (q) => q.attempts(deliveryId))
		}),
		audit: base.handler(({ context }) => run(context, (q) => q.audit())),
	},
}

export type Router = typeof router
