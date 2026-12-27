import { useQuery } from "@tanstack/react-query"
import { Link, useNavigate, useSearch } from "@tanstack/react-router"
import { Activity, ArrowRight } from "lucide-react"
import { useState } from "react"
import { orpc, REFRESH_MS } from "../api.ts"
import { ago, Badge, EmptyState, Failed, Loading, MetricCard, number, PageHead, percent, Segmented, type Tone } from "../ui.tsx"

export const WINDOWS = { "24h": 24, "7d": 168, "30d": 720 } as const
export type WindowKey = keyof typeof WINDOWS
const WINDOW_LABEL: Record<WindowKey, string> = { "24h": "24h", "7d": "7 days", "30d": "30 days" }
const WINDOW_TEXT: Record<WindowKey, string> = { "24h": "Last 24 hours", "7d": "Last 7 days", "30d": "Last 30 days" }

type Point = { readonly at: string; readonly events: number; readonly delivered: number; readonly failed: number }

const niceStep = (max: number) => {
	const raw = Math.max(1, max) / 3
	const magnitude = 10 ** Math.floor(Math.log10(raw))
	const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw
	return Math.max(1, Math.ceil(step))
}
const pointLabel = (iso: string, bucket: "hour" | "day") =>
	bucket === "hour"
		? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
		: new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" })

const Chart = ({ points, bucket, table }: { points: ReadonlyArray<Point>; bucket: "hour" | "day"; table: boolean }) => {
	const [hover, setHover] = useState<number | undefined>(undefined)
	if (table)
		return (
			<div className="table-wrap flat">
				<table className="table">
					<thead>
						<tr>
							<th>{bucket === "hour" ? "Hour" : "Day"}</th>
							<th className="num">Events</th>
							<th className="num">Delivered attempts</th>
							<th className="num">Failed attempts</th>
						</tr>
					</thead>
					<tbody>
						{points.map((p) => (
							<tr key={p.at}>
								<td>{pointLabel(p.at, bucket)}</td>
								<td className="num">{number.format(p.events)}</td>
								<td className="num">{number.format(p.delivered)}</td>
								<td className="num">{number.format(p.failed)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		)
	const step = niceStep(Math.max(...points.map((p) => p.events)))
	const top = step * 3
	const every = bucket === "hour" ? 6 : points.length > 10 ? 7 : 1
	const active = hover === undefined ? undefined : points[hover]
	return (
		<div className="chart">
			<div className="chart-area">
				<div className="chart-y" aria-hidden="true">
					{[3, 2, 1, 0].map((i) => (
						<span key={i} style={{ top: `${(1 - i / 3) * 100}%` }}>
							{number.format(step * i)}
						</span>
					))}
				</div>
				<div className="chart-plot" role="img" aria-label={`Events received per ${bucket}, ${points.length} ${bucket}s`}>
					{[1, 2, 3].map((i) => (
						<span key={i} className="chart-grid" style={{ top: `${(1 - i / 3) * 100}%` }} aria-hidden="true" />
					))}
					<div className="chart-bars">
						{points.map((p, i) => (
							<span
								key={p.at}
								className={`chart-bar${p.events === 0 ? " zero" : ""}${i === points.length - 1 ? " current" : ""}${hover === i ? " hover" : ""}`}
								style={{ height: `${Math.min(100, (p.events / top) * 100)}%` }}
								onMouseEnter={() => setHover(i)}
								onMouseLeave={() => setHover(undefined)}
							/>
						))}
					</div>
				</div>
			</div>
			<div className="chart-x" aria-hidden="true">
				{points.map((p, i) =>
					i === points.length - 1 ? (
						<span key={p.at} className="now">
							{bucket === "hour" ? "Now" : "Today"}
						</span>
					) : i % every === 0 ? (
						<span key={p.at} style={{ left: `${(i / points.length) * 100}%` }}>
							{pointLabel(p.at, bucket)}
						</span>
					) : null,
				)}
			</div>
			<div className="chart-tip" aria-live="polite">
				{active
					? `${pointLabel(active.at, bucket)} · ${number.format(active.events)} events · ${number.format(active.delivered)} delivered · ${number.format(active.failed)} failed attempts`
					: "Hover a bar for details"}
			</div>
		</div>
	)
}

const StateCard = ({
	title,
	window,
	rows,
	empty,
	link,
}: {
	title: string
	window: string
	rows: ReadonlyArray<{ state: string; count: number }>
	empty: string
	link: { to: "/events" | "/deliveries"; text: string }
}) => {
	const total = rows.reduce((sum, r) => sum + r.count, 0)
	return (
		<section className="panel state-card">
			<div className="panel-head">
				<div>
					<h2 className="panel-title">{title}</h2>
					<p className="panel-sub">{window}</p>
				</div>
				<Link to={link.to} className="link">
					{link.text} <ArrowRight size={14} aria-hidden="true" />
				</Link>
			</div>
			{rows.length === 0 ? (
				<p className="muted state-empty">{empty}</p>
			) : (
				<ul className="state-rows">
					{rows.map((r) => (
						<li key={r.state}>
							<Badge value={r.state} />
							<span className="state-count">{number.format(r.count)}</span>
							<span className="state-share">{percent(r.count, total)}</span>
						</li>
					))}
				</ul>
			)}
		</section>
	)
}

const ORDER: Record<string, number> = {
	routed: 0,
	delivered: 0,
	pending: 1,
	processing: 1,
	retrying: 2,
	quarantined: 2,
	unresolved: 3,
	dead_letter: 4,
}
const sorted = (rows: ReadonlyArray<{ state: string; count: number }>) =>
	[...rows].toSorted((a, b) => (ORDER[a.state] ?? 9) - (ORDER[b.state] ?? 9) || b.count - a.count)

export const Overview = () => {
	const search = useSearch({ from: "/" })
	const navigate = useNavigate({ from: "/" })
	const windowKey: WindowKey = search.window ?? "24h"
	const [table, setTable] = useState(false)
	const overview = useQuery({
		...orpc.dashboard.overview.queryOptions({ input: { windowHours: WINDOWS[windowKey] } }),
		refetchInterval: REFRESH_MS,
		placeholderData: (previous) => previous,
	})
	const period = (
		<Segmented
			label="Period"
			options={Object.entries(WINDOW_LABEL) as ReadonlyArray<readonly [WindowKey, string]>}
			value={windowKey}
			onChange={(value) => navigate({ search: { window: value === "24h" ? undefined : value } })}
		/>
	)
	if (overview.isPending)
		return (
			<div className="page">
				<PageHead title="Overview" description="Gateway health across all projects" aside={period} />
				<Loading what="overview" />
			</div>
		)
	if (overview.isError)
		return (
			<div className="page">
				<PageHead title="Overview" description="Gateway health across all projects" aside={period} />
				<Failed error={overview.error} />
			</div>
		)
	const o = overview.data
	const windowText = WINDOW_TEXT[windowKey]
	const short = windowKey === "24h" ? "24h" : WINDOW_LABEL[windowKey]
	const events = Object.fromEntries(o.events.map((e) => [e.state, e.count]))
	const deliveries = Object.fromEntries(o.deliveries.map((d) => [d.state, d.count]))
	const eventsTotal = o.events.reduce((sum, e) => sum + e.count, 0)
	const deliveriesTotal = o.deliveries.reduce((sum, d) => sum + d.count, 0)
	const delivered = deliveries.delivered ?? 0
	const trend = o.eventsPrevious > 0 ? ((eventsTotal - o.eventsPrevious) / o.eventsPrevious) * 100 : undefined
	const successRate = deliveriesTotal > 0 ? (delivered / deliveriesTotal) * 100 : undefined
	const successTone: Tone = successRate === undefined || successRate >= 99 ? "success" : successRate >= 95 ? "warning" : "danger"
	const sourcesTotal = o.sources.reduce((s, p) => s + p.count, 0)
	const peak = o.series.reduce<Point | undefined>((best, p) => (!best || p.events > best.events ? p : best), undefined)
	const firstBreaker = o.breakers[0]
	return (
		<div className="page">
			<PageHead
				title="Overview"
				description={`Gateway health across all projects · updated ${new Date(o.generatedAt).toLocaleTimeString()}, refreshes every ${REFRESH_MS / 1000}s`}
				aside={period}
			/>
			<div className="kpis">
				<MetricCard
					label={`Events received, ${short}`}
					value={eventsTotal}
					pill={trend === undefined ? undefined : `${trend >= 0 ? "+" : ""}${trend.toFixed(1)}%`}
					pillTone={trend !== undefined && trend < 0 ? "neutral" : "success"}
					note={`${number.format(events.routed ?? 0)} routed · ${number.format(events.quarantined ?? 0)} quarantined`}
				/>
				<MetricCard
					label={`Delivered, ${short}`}
					value={delivered}
					pill={successRate === undefined ? undefined : percent(delivered, deliveriesTotal)}
					pillTone={successTone}
					note={`Success rate · ${number.format(deliveries.retrying ?? 0)} retrying`}
				/>
				<MetricCard
					label="Dead letters"
					value={o.deadLetters}
					pill={o.deadLetters > 0 ? "Needs replay" : undefined}
					pillTone="danger"
					note={o.oldestDeadLetter ? `Oldest ${ago(o.oldestDeadLetter.at)} · ${o.oldestDeadLetter.app}` : "Nothing to replay"}
				/>
				<MetricCard
					label="Circuit breakers"
					value={`${o.openBreakers} open`}
					pill={o.openBreakers > 0 ? "Degraded" : "Healthy"}
					pillTone={o.openBreakers > 0 ? "warning" : "success"}
					note={
						firstBreaker
							? `${firstBreaker.host} paused${firstBreaker.openUntil ? ` until ${new Date(firstBreaker.openUntil).toLocaleTimeString()}` : ""}`
							: "All destinations closed"
					}
				/>
			</div>
			<section className="panel strip" aria-label="Configuration">
				<div>
					<span className="strip-label">Projects</span>
					<span className="strip-value">{number.format(o.applications)}</span>
					<span className="strip-note">
						{o.organizations} organization{o.organizations === 1 ? "" : "s"}
					</span>
				</div>
				<div>
					<span className="strip-label">Provider sources</span>
					<span className="strip-value">{number.format(sourcesTotal)}</span>
					<span className="strip-note">{o.sources.map((s) => `${s.provider} ${s.count}`).join(" · ") || "None yet"}</span>
				</div>
				<div>
					<span className="strip-label">Active subscriptions</span>
					<span className="strip-value">{number.format(o.activeSubscriptions)}</span>
					<span className="strip-note">
						Delivering to {o.deliveringApplications} project{o.deliveringApplications === 1 ? "" : "s"}
					</span>
				</div>
				<div>
					<span className="strip-label">Open work</span>
					<span className="strip-value">{number.format(o.openWork)}</span>
					<span className={`strip-note${o.overdueWork > 0 ? " tone-warning" : ""}`}>
						{o.overdueWork > 0 ? `${o.overdueWork} overdue` : "Nothing overdue"}
					</span>
				</div>
			</section>
			<section className="panel">
				<div className="panel-head">
					<div>
						<h2 className="panel-title">Events received</h2>
						<p className="panel-sub">
							{windowText} · {o.bucket === "hour" ? "hourly" : "daily"}
							{peak && peak.events > 0
								? ` · peak ${number.format(peak.events)} ${o.bucket === "hour" ? "at" : "on"} ${pointLabel(peak.at, o.bucket)}`
								: ""}
						</p>
					</div>
					<div className="panel-head-actions">
						<div className="legend" aria-hidden="true">
							<span>
								<i className="swatch" /> Previous {o.bucket}s
							</span>
							<span>
								<i className="swatch current" /> Current {o.bucket}
							</span>
						</div>
						{eventsTotal > 0 ? (
							<button type="button" className="btn btn-secondary" onClick={() => setTable(!table)}>
								{table ? "Show chart" : "Show table"}
							</button>
						) : null}
					</div>
				</div>
				{eventsTotal === 0 ? (
					<EmptyState icon={Activity} title={`No events in the ${windowText.toLowerCase()}`} text="Incoming webhooks will show up here." />
				) : (
					<Chart points={o.series} bucket={o.bucket} table={table} />
				)}
			</section>
			<div className="row-2">
				<StateCard
					title="Events by routing state"
					window={windowText}
					rows={sorted(o.events)}
					empty={`No events in the ${windowText.toLowerCase()}.`}
					link={{ to: "/events", text: "View events" }}
				/>
				<StateCard
					title="Deliveries by state"
					window={windowText}
					rows={sorted(o.deliveries)}
					empty={`No deliveries in the ${windowText.toLowerCase()}.`}
					link={{ to: "/deliveries", text: "View deliveries" }}
				/>
			</div>
		</div>
	)
}
