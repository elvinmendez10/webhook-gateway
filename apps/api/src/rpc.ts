/**
 * oRPC management router (WG-006 mount; procedures grow in WG-031..033).
 * Context is built per request AFTER authentication, so procedures never see unauthenticated calls.
 *
 * `dashboard.*` (WG-041): read-only operational views. Metadata only (ids, states, counts, timestamps, error
 * codes); never payloads, delivery bodies or secret values. Inputs are validated before any query runs.
 */
import { ORPCError, os } from "@orpc/server"
import { Effect } from "effect"
import { type ConnectProjectInput, type ConnectResult, type DashboardQueries, OVERVIEW_WINDOWS } from "@webhook-gateway/db"

export interface RpcContext {
	readonly environment: string
	readonly providers: ReadonlyArray<string>
	/** External HTTPS origin providers post to; lets the dashboard show full ingress URLs. */
	readonly publicBaseUrl?: string
	readonly requestId: string
	/** Present when the management listener has database access (always in production). */
	readonly dashboard?: DashboardQueries
	/** Audited mutations available to the dashboard (WG-041 "Connect project"). */
	readonly operations?: ProjectOperations
}

export interface ProjectOperations {
	readonly connect: (input: ConnectProjectInput) => Effect.Effect<ConnectResult, unknown>
	/** True when the secret store holds a non-empty value for the reference. Never returns the value. */
	readonly secretConfigured: (secretRef: string) => Promise<boolean>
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

const SECRET_REF = /^subscriptions\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+$/
const stringField = (i: Record<string, unknown>, key: string, max = 2048) => {
	const value = i[key]
	if (typeof value !== "string" || value.length === 0 || value.length > max)
		throw new ORPCError("BAD_REQUEST", { message: `invalid ${key}` })
	return value
}

export const router = {
	system: {
		status: base.handler(({ context }) => ({
			service: "webhook-gateway",
			environment: context.environment,
			providers: context.providers,
			publicBaseUrl: context.publicBaseUrl ?? null,
		})),
	},
	dashboard: {
		overview: base.handler(({ context, input }) => {
			const raw = record(input).windowHours
			const windowHours = OVERVIEW_WINDOWS.find((w) => w === raw)
			if (raw !== undefined && raw !== null && windowHours === undefined)
				throw new ORPCError("BAD_REQUEST", { message: "invalid windowHours" })
			return run(context, (q) => q.overview(windowHours ? { windowHours } : {}))
		}),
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
	projects: {
		/**
		 * Connect a project to an existing provider source (the `gw:subscribe` CLI as an audited procedure).
		 * The environment is always the deployment's own: a production gateway never creates staging wiring.
		 */
		connect: base.handler(async ({ context, input }) => {
			if (!context.operations) throw new ORPCError("SERVICE_UNAVAILABLE", { message: "operations unavailable" })
			const i = record(input)
			const environment = (context.environment === "test" ? "development" : context.environment) as ConnectProjectInput["environment"]
			const types = i.eventTypes
			if (!Array.isArray(types) || !types.every((t): t is string => typeof t === "string"))
				throw new ORPCError("BAD_REQUEST", { message: "invalid eventTypes" })
			const ownership = record(i.ownership)
			const connectInput: ConnectProjectInput = {
				org: stringField(i, "org", 200),
				environment,
				app: stringField(i, "app", 63),
				sourcePublicId: stringField(i, "source", 64),
				url: stringField(i, "url"),
				approvedHost: stringField(i, "approvedHost", 253),
				secretRef: stringField(i, "secretRef", 200),
				eventTypes: types,
				actor: `dashboard:${stringField(i, "actor", 200)}`,
				...(typeof ownership.kind === "string" && typeof ownership.id === "string" && ownership.id
					? { ownership: { kind: ownership.kind, id: ownership.id } }
					: {}),
			}
			const result = await Effect.runPromise(Effect.result(context.operations.connect(connectInput)))
			if (result._tag === "Failure") throw new ORPCError("SERVICE_UNAVAILABLE", { message: "database unavailable" })
			if (result.success._tag === "Rejected") return result.success
			return { ...result.success, secretConfigured: await context.operations.secretConfigured(connectInput.secretRef).catch(() => false) }
		}),
		secretStatus: base.handler(async ({ context, input }) => {
			if (!context.operations) throw new ORPCError("SERVICE_UNAVAILABLE", { message: "operations unavailable" })
			const secretRef = stringField(record(input), "secretRef", 200)
			if (!SECRET_REF.test(secretRef)) throw new ORPCError("BAD_REQUEST", { message: "invalid secretRef" })
			return { secretRef, configured: await context.operations.secretConfigured(secretRef).catch(() => false) }
		}),
	},
}

export type Router = typeof router
