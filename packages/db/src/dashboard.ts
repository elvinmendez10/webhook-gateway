/**
 * Read-only operational views for the management dashboard (WG-041 on WG-032-style procedures).
 *
 * Metadata only: identifiers, states, counts, timestamps and error codes. Never payloads, delivery bodies,
 * provider data, secrets or secret values (secret *references* are names, not values). Every list is bounded.
 */
import { sql } from "drizzle-orm"
import type { DatabaseUnavailable } from "@webhook-gateway/contracts"
import type { Effect } from "effect"
import { type Db, query } from "./client.ts"

const rows = <T>(result: unknown) => result as unknown as ReadonlyArray<T>
const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : value === null || value === undefined ? null : String(value))
const count = (value: unknown) => Number(value ?? 0)
const LIMIT = 200
/** Event types of a subscription filter (stored as JSON); never the filter's other content. */
const typesOf = (filter: unknown): ReadonlyArray<string> => {
	const value = typeof filter === "string" ? (JSON.parse(filter) as unknown) : filter
	const types = (value as { eventTypes?: unknown })?.eventTypes
	return Array.isArray(types) ? types.filter((t): t is string => typeof t === "string") : []
}

/** Overview windows the dashboard offers: last 24 hours (hourly buckets), 7 or 30 days (daily buckets). */
export const OVERVIEW_WINDOWS = [24, 168, 720] as const
export type OverviewWindow = (typeof OVERVIEW_WINDOWS)[number]

export interface DashboardOverview {
	readonly generatedAt: string
	readonly windowHours: OverviewWindow
	readonly bucket: "hour" | "day"
	readonly organizations: number
	readonly applications: number
	/** Applications with at least one enabled subscription. */
	readonly deliveringApplications: number
	readonly sources: ReadonlyArray<{ readonly provider: string; readonly count: number }>
	readonly activeSubscriptions: number
	/** Events received in the window, by routing state. */
	readonly events: ReadonlyArray<{ readonly state: string; readonly count: number }>
	/** Events received in the window just before this one (for the trend). */
	readonly eventsPrevious: number
	/** Deliveries created in the window, by state. */
	readonly deliveries: ReadonlyArray<{ readonly state: string; readonly count: number }>
	readonly deadLetters: number
	readonly oldestDeadLetter: { readonly at: string; readonly app: string } | null
	readonly openWork: number
	/** Open work rows due more than a minute ago. */
	readonly overdueWork: number
	readonly oldestDueAgeMs: number
	readonly openBreakers: number
	readonly breakers: ReadonlyArray<{
		readonly host: string
		readonly state: string
		readonly openUntil: string | null
		readonly failures: number
	}>
	readonly lastEventAt: string | null
	readonly series: ReadonlyArray<{ readonly at: string; readonly events: number; readonly delivered: number; readonly failed: number }>
}

export interface DashboardProject {
	readonly appId: string
	readonly slug: string
	readonly environment: string
	readonly status: string
	readonly organization: string
	readonly subscriptions: number
	readonly activeSubscriptions: number
	readonly delivered24h: number
	readonly failing: number
	readonly deadLetters: number
	readonly lastDeliveryAt: string | null
	readonly destinations: ReadonlyArray<{
		readonly host: string
		readonly enabled: boolean
		readonly breaker: string
		readonly maxConcurrency: number
		readonly ratePerSecond: number
	}>
	readonly subscriptionList: ReadonlyArray<{
		readonly id: string
		readonly source: string
		readonly provider: string
		readonly url: string
		readonly enabled: boolean
		readonly eventTypes: ReadonlyArray<string>
	}>
	readonly ownership: ReadonlyArray<{ readonly kind: string; readonly count: number }>
}

export interface DashboardSource {
	readonly publicId: string
	readonly provider: string
	readonly account: string
	readonly organization: string
	readonly environment: string
	readonly status: string
	readonly events24h: number
	readonly quarantined24h: number
	readonly lastEventAt: string | null
	readonly subscribers: number
}

export interface DashboardEvent {
	readonly id: string
	readonly receivedAt: string
	readonly provider: string
	readonly source: string
	readonly type: string | null
	readonly state: string
	readonly reason: string | null
	readonly deliveries: number
	readonly delivered: number
}

export interface DashboardDelivery {
	readonly id: string
	readonly createdAt: string
	readonly app: string
	readonly eventType: string | null
	readonly host: string
	readonly state: string
	readonly cycle: number
	readonly attempts: number
	readonly lastError: string | null
	readonly deliveredAt: string | null
	readonly dueAt: string | null
}

export interface DashboardAttempt {
	readonly cycle: number
	readonly attempt: number
	readonly startedAt: string
	readonly finishedAt: string | null
	readonly outcome: string | null
	readonly httpStatus: number | null
	readonly elapsedMs: number | null
	readonly errorCode: string | null
}

export interface DashboardAudit {
	readonly at: string
	readonly actor: string
	readonly action: string
	readonly target: string
}

export interface DashboardQueries {
	readonly overview: (filter?: { readonly windowHours?: OverviewWindow }) => Effect.Effect<DashboardOverview, DatabaseUnavailable>
	readonly projects: () => Effect.Effect<ReadonlyArray<DashboardProject>, DatabaseUnavailable>
	readonly sources: () => Effect.Effect<ReadonlyArray<DashboardSource>, DatabaseUnavailable>
	readonly events: (filter: {
		readonly state?: string
		readonly provider?: string
	}) => Effect.Effect<ReadonlyArray<DashboardEvent>, DatabaseUnavailable>
	readonly deliveries: (filter: {
		readonly state?: string
		readonly appId?: string
	}) => Effect.Effect<ReadonlyArray<DashboardDelivery>, DatabaseUnavailable>
	readonly attempts: (deliveryId: string) => Effect.Effect<ReadonlyArray<DashboardAttempt>, DatabaseUnavailable>
	readonly audit: () => Effect.Effect<ReadonlyArray<DashboardAudit>, DatabaseUnavailable>
}

export const makeDashboardQueries = (db: Db): DashboardQueries => ({
	overview: (filter = {}) =>
		query("dashboard_overview", async (): Promise<DashboardOverview> => {
			const windowHours: OverviewWindow = filter.windowHours ?? 24
			const bucket = windowHours === 24 ? "hour" : "day"
			const span = sql.raw(`interval '${windowHours} hours'`)
			const step = sql.raw(bucket === "hour" ? "interval '1 hour'" : "interval '1 day'")
			const unit = sql.raw(`'${bucket}'`)
			const buckets = sql.raw(String(bucket === "hour" ? 23 : windowHours / 24 - 1))
			const [totals] = rows<Record<string, unknown>>(
				await db.execute(sql`
					select
						(select count(*) from organizations) as organizations,
						(select count(*) from applications) as applications,
						(select count(distinct app_id) from subscriptions where enabled) as delivering_applications,
						(select count(*) from subscriptions where enabled) as active_subscriptions,
						(select count(*) from events where received_at > now() - 2 * ${span} and received_at <= now() - ${span}) as events_previous,
						(select count(*) from deliveries where state = 'dead_letter') as dead_letters,
						(select count(*) from outbox where completed_at is null) as open_work,
						(select count(*) from outbox where completed_at is null and available_at <= now() - interval '1 minute') as overdue_work,
						(select coalesce(extract(epoch from now() - min(available_at)) * 1000, 0) from outbox
							where completed_at is null and available_at <= now()) as oldest_due_ms,
						(select count(*) from destination_limits where breaker_state <> 'closed') as open_breakers,
						(select max(received_at) from events) as last_event_at`),
			)
			const sources = rows<{ provider: string; n: unknown }>(
				await db.execute(
					sql`select pa.provider, count(*) as n from sources s join provider_accounts pa on pa.id = s.provider_account_id group by 1 order by 1`,
				),
			)
			const events = rows<{ state: string; n: unknown }>(
				await db.execute(
					sql`select routing_state as state, count(*) as n from events where received_at > now() - ${span} group by 1 order by 1`,
				),
			)
			const deliveries = rows<{ state: string; n: unknown }>(
				await db.execute(sql`select state, count(*) as n from deliveries where created_at > now() - ${span} group by 1 order by 1`),
			)
			const [oldest] = rows<{ at: unknown; app: string }>(
				await db.execute(sql`
					select d.created_at as at, a.slug as app from deliveries d join applications a on a.id = d.app_id
					where d.state = 'dead_letter' order by d.created_at limit 1`),
			)
			const breakers = rows<{ host: string; state: string; open_until: unknown; failures: unknown }>(
				await db.execute(sql`
					select d.approved_host as host, l.breaker_state as state, l.open_until, l.consecutive_failures as failures
					from destination_limits l join destinations d on d.id = l.destination_id
					where l.breaker_state <> 'closed' order by d.approved_host limit 20`),
			)
			const series = rows<{ at: unknown; events: unknown; delivered: unknown; failed: unknown }>(
				await db.execute(sql`
					with b as (select generate_series(date_trunc(${unit}, now()) - ${buckets} * ${step}, date_trunc(${unit}, now()), ${step}) as at)
					select b.at,
						(select count(*) from events e where e.received_at >= b.at and e.received_at < b.at + ${step}) as events,
						(select count(*) from delivery_attempts a where a.finished_at >= b.at and a.finished_at < b.at + ${step} and a.outcome = 'delivered') as delivered,
						(select count(*) from delivery_attempts a where a.finished_at >= b.at and a.finished_at < b.at + ${step} and a.outcome in ('retryable', 'dead_letter', 'uncertain')) as failed
					from b order by b.at`),
			)
			return {
				generatedAt: new Date().toISOString(),
				windowHours,
				bucket,
				organizations: count(totals?.organizations),
				applications: count(totals?.applications),
				deliveringApplications: count(totals?.delivering_applications),
				sources: sources.map((r) => ({ provider: r.provider, count: count(r.n) })),
				activeSubscriptions: count(totals?.active_subscriptions),
				events: events.map((r) => ({ state: r.state, count: count(r.n) })),
				eventsPrevious: count(totals?.events_previous),
				deliveries: deliveries.map((r) => ({ state: r.state, count: count(r.n) })),
				deadLetters: count(totals?.dead_letters),
				oldestDeadLetter: oldest ? { at: iso(oldest.at)!, app: oldest.app } : null,
				openWork: count(totals?.open_work),
				overdueWork: count(totals?.overdue_work),
				oldestDueAgeMs: Math.round(count(totals?.oldest_due_ms)),
				openBreakers: count(totals?.open_breakers),
				breakers: breakers.map((r) => ({ host: r.host, state: r.state, openUntil: iso(r.open_until), failures: count(r.failures) })),
				lastEventAt: iso(totals?.last_event_at),
				series: series.map((r) => ({ at: iso(r.at)!, events: count(r.events), delivered: count(r.delivered), failed: count(r.failed) })),
			}
		}),

	projects: () =>
		query("dashboard_projects", async (): Promise<ReadonlyArray<DashboardProject>> => {
			const apps = rows<Record<string, unknown>>(
				await db.execute(sql`
					select a.id, a.slug, a.environment, a.status, o.name as organization,
						(select count(*) from subscriptions s where s.app_id = a.id) as subscriptions,
						(select count(*) from subscriptions s where s.app_id = a.id and s.enabled) as active_subscriptions,
						(select count(*) from deliveries d where d.app_id = a.id and d.state = 'delivered' and d.delivered_at > now() - interval '24 hours') as delivered_24h,
						(select count(*) from deliveries d where d.app_id = a.id and d.state = 'retrying') as failing,
						(select count(*) from deliveries d where d.app_id = a.id and d.state = 'dead_letter') as dead_letters,
						(select max(d.delivered_at) from deliveries d where d.app_id = a.id) as last_delivery_at
					from applications a join organizations o on o.id = a.org_id
					order by o.name, a.environment, a.slug
					limit ${LIMIT}`),
			)
			const destinations = rows<Record<string, unknown>>(
				await db.execute(sql`
					select d.app_id, d.approved_host, d.enabled, coalesce(l.breaker_state, 'closed') as breaker,
						coalesce(l.max_concurrency, 3) as max_concurrency, coalesce(l.rate_per_second, 5) as rate_per_second
					from destinations d left join destination_limits l on l.destination_id = d.id order by d.approved_host`),
			)
			const subscriptions = rows<Record<string, unknown>>(
				await db.execute(sql`
					select s.id, s.app_id, s.enabled, src.public_id as source, pa.provider, v.url, v.filter_json as filter
					from subscriptions s
					join subscription_versions v on v.id = s.active_version_id
					join sources src on src.id = s.source_id
					join provider_accounts pa on pa.id = src.provider_account_id
					order by pa.provider, v.url`),
			)
			const ownership = rows<{ app_id: string; kind: string; n: unknown }>(
				await db.execute(sql`select app_id, resource_kind as kind, count(*) as n from resource_ownership group by 1, 2 order by 2`),
			)

			return apps.map((a) => ({
				appId: String(a.id),
				slug: String(a.slug),
				environment: String(a.environment),
				status: String(a.status),
				organization: String(a.organization),
				subscriptions: count(a.subscriptions),
				activeSubscriptions: count(a.active_subscriptions),
				delivered24h: count(a.delivered_24h),
				failing: count(a.failing),
				deadLetters: count(a.dead_letters),
				lastDeliveryAt: iso(a.last_delivery_at),
				destinations: destinations
					.filter((d) => d.app_id === a.id)
					.map((d) => ({
						host: String(d.approved_host),
						enabled: Boolean(d.enabled),
						breaker: String(d.breaker),
						maxConcurrency: count(d.max_concurrency),
						ratePerSecond: count(d.rate_per_second),
					})),
				subscriptionList: subscriptions
					.filter((s) => s.app_id === a.id)
					.map((s) => ({
						id: String(s.id),
						source: String(s.source),
						provider: String(s.provider),
						url: String(s.url),
						enabled: Boolean(s.enabled),
						eventTypes: typesOf(s.filter),
					})),
				ownership: ownership.filter((o) => o.app_id === a.id).map((o) => ({ kind: o.kind, count: count(o.n) })),
			}))
		}),

	sources: () =>
		query("dashboard_sources", async () =>
			rows<Record<string, unknown>>(
				await db.execute(sql`
					select s.public_id, pa.provider, pa.external_account_ref as account, o.name as organization, s.environment, s.status,
						(select count(*) from events e where e.source_id = s.id and e.received_at > now() - interval '24 hours') as events_24h,
						(select count(*) from events e where e.source_id = s.id and e.received_at > now() - interval '24 hours' and e.routing_state = 'quarantined') as quarantined_24h,
						(select max(e.received_at) from events e where e.source_id = s.id) as last_event_at,
						(select count(distinct sub.app_id) from subscriptions sub where sub.source_id = s.id and sub.enabled) as subscribers
					from sources s join provider_accounts pa on pa.id = s.provider_account_id join organizations o on o.id = s.org_id
					order by pa.provider, o.name, s.environment
					limit ${LIMIT}`),
			).map((r): DashboardSource => ({
				publicId: String(r.public_id),
				provider: String(r.provider),
				account: String(r.account),
				organization: String(r.organization),
				environment: String(r.environment),
				status: String(r.status),
				events24h: count(r.events_24h),
				quarantined24h: count(r.quarantined_24h),
				lastEventAt: iso(r.last_event_at),
				subscribers: count(r.subscribers),
			})),
		),

	events: (filter) =>
		query("dashboard_events", async () =>
			rows<Record<string, unknown>>(
				await db.execute(sql`
					select e.id, e.received_at, pa.provider, s.public_id as source, e.event_type, e.routing_state, e.quarantine_reason,
						(select count(*) from deliveries d where d.event_id = e.id) as deliveries,
						(select count(*) from deliveries d where d.event_id = e.id and d.state = 'delivered') as delivered
					from events e join sources s on s.id = e.source_id join provider_accounts pa on pa.id = e.provider_account_id
					where (${filter.state ?? null}::text is null or e.routing_state = ${filter.state ?? null})
						and (${filter.provider ?? null}::text is null or pa.provider = ${filter.provider ?? null})
					order by e.received_at desc
					limit ${LIMIT}`),
			).map((r): DashboardEvent => ({
				id: String(r.id),
				receivedAt: iso(r.received_at)!,
				provider: String(r.provider),
				source: String(r.source),
				type: r.event_type === null ? null : String(r.event_type),
				state: String(r.routing_state),
				reason: r.quarantine_reason === null ? null : String(r.quarantine_reason),
				deliveries: count(r.deliveries),
				delivered: count(r.delivered),
			})),
		),

	deliveries: (filter) =>
		query("dashboard_deliveries", async () =>
			rows<Record<string, unknown>>(
				await db.execute(sql`
					select d.id, d.created_at, a.slug as app, e.event_type, dst.approved_host as host, d.state, d.cycle, d.attempt_count,
						d.last_error_code, d.delivered_at, d.due_at
					from deliveries d
					join applications a on a.id = d.app_id
					join events e on e.id = d.event_id
					join subscription_versions v on v.id = d.subscription_version_id
					join destinations dst on dst.id = v.destination_id
					where (${filter.state ?? null}::text is null or d.state = ${filter.state ?? null})
						and (${filter.appId ?? null}::uuid is null or d.app_id = ${filter.appId ?? null}::uuid)
					order by d.created_at desc
					limit ${LIMIT}`),
			).map((r): DashboardDelivery => ({
				id: String(r.id),
				createdAt: iso(r.created_at)!,
				app: String(r.app),
				eventType: r.event_type === null ? null : String(r.event_type),
				host: String(r.host),
				state: String(r.state),
				cycle: count(r.cycle),
				attempts: count(r.attempt_count),
				lastError: r.last_error_code === null ? null : String(r.last_error_code),
				deliveredAt: iso(r.delivered_at),
				dueAt: iso(r.due_at),
			})),
		),

	attempts: (deliveryId) =>
		query("dashboard_attempts", async () =>
			rows<Record<string, unknown>>(
				await db.execute(sql`
					select cycle, attempt_number, started_at, finished_at, outcome, http_status, elapsed_ms, error_code
					from delivery_attempts where delivery_id = ${deliveryId}::uuid order by cycle, attempt_number limit ${LIMIT}`),
			).map((r): DashboardAttempt => ({
				cycle: count(r.cycle),
				attempt: count(r.attempt_number),
				startedAt: iso(r.started_at)!,
				finishedAt: iso(r.finished_at),
				outcome: r.outcome === null ? null : String(r.outcome),
				httpStatus: r.http_status === null ? null : count(r.http_status),
				elapsedMs: r.elapsed_ms === null ? null : count(r.elapsed_ms),
				errorCode: r.error_code === null ? null : String(r.error_code),
			})),
		),

	audit: () =>
		query("dashboard_audit", async () =>
			rows<Record<string, unknown>>(
				await db.execute(sql`select created_at, actor, action, target_type, target_id from audit_log order by id desc limit ${LIMIT}`),
			).map((r): DashboardAudit => ({
				at: iso(r.created_at)!,
				actor: String(r.actor),
				action: String(r.action),
				target: `${String(r.target_type)}${r.target_id ? `:${String(r.target_id)}` : ""}`,
			})),
		),
})
