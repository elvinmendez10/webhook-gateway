import "@fontsource/inter/latin-400.css"
import "@fontsource/inter/latin-500.css"
import "@fontsource/inter/latin-600.css"
import "@fontsource/geist-sans/latin-500.css"
import "@fontsource/geist-sans/latin-600.css"
import "@fontsource/geist-mono/latin-400.css"
import "@fontsource/geist-mono/latin-600.css"
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider, useNavigate, useSearch } from "@tanstack/react-router"
import { Activity, ArrowRight, ChevronDown, ChevronRight, Globe, Plus, Route, Search, Send, Unplug, Webhook } from "lucide-react"
import { Fragment, type ReactNode, StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"
import { orpc, REFRESH_MS } from "./api.ts"
import { ConnectProject } from "./connect.tsx"
import {
	ago,
	Badge,
	compactTypes,
	CopyIcon,
	EmptyState,
	EnvBadge,
	Failed,
	label,
	Loading,
	Metric,
	Note,
	number,
	PageHead,
	ProviderIcon,
	sentence,
	StateTabs,
	ThemeToggle,
	time,
} from "./ui.tsx"

const useStatus = () => useQuery({ ...orpc.system.status.queryOptions(), refetchInterval: 30_000 })

const countBy = <T,>(rows: ReadonlyArray<T>, key: (row: T) => string) => {
	const counts: Record<string, number> = {}
	for (const row of rows) counts[key(row)] = (counts[key(row)] ?? 0) + 1
	return counts
}
/** Tabs show the states present in the data, in a stable order, plus the one currently selected. */
const tabStates = (order: ReadonlyArray<string>, counts: Record<string, number>, current: string) =>
	order.filter((state) => (counts[state] ?? 0) > 0 || state === current)

// ---- overview --------------------------------------------------------------------------------------------

type Hour = { readonly hour: string; readonly events: number; readonly delivered: number; readonly failed: number }
const hourLabel = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit" })

/** 24 hourly bars (events received). Hover a bar for exact numbers; the table view lists every hour. */
const HourlyChart = ({ hours, table }: { hours: ReadonlyArray<Hour>; table: boolean }) => {
	const [hover, setHover] = useState<number | undefined>(undefined)
	if (table)
		return (
			<div className="table-wrap">
				<table className="table">
					<thead>
						<tr>
							<th>Hour</th>
							<th className="num">Events</th>
							<th className="num">Delivered attempts</th>
							<th className="num">Failed attempts</th>
						</tr>
					</thead>
					<tbody>
						{hours.map((h) => (
							<tr key={h.hour}>
								<td>{time(h.hour)}</td>
								<td className="num">{h.events}</td>
								<td className="num">{h.delivered}</td>
								<td className="num">{h.failed}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		)
	const max = Math.max(1, ...hours.map((h) => h.events))
	const width = 1140
	const height = 200
	const gap = 4
	const bar = (width - gap * (hours.length - 1)) / hours.length
	const active = hover === undefined ? undefined : hours[hover]
	return (
		<div className="chart">
			<div className="chart-tip" aria-live="polite">
				{active
					? `${time(active.hour)} · ${active.events} events · ${active.delivered} delivered · ${active.failed} failed attempts`
					: "Hover a bar for details"}
			</div>
			<svg viewBox={`0 0 ${width} ${height + 22}`} role="img" aria-label="Events received per hour, last 24 hours">
				<line x1="0" x2={width} y1={height} y2={height} className="axis" />
				{hours.map((h, i) => {
					const x = i * (bar + gap)
					const barHeight = (h.events / max) * (height - 12)
					return (
						<g key={h.hour} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(undefined)}>
							<rect x={x} y={0} width={bar} height={height} fill="transparent" />
							{h.events > 0 ? (
								<path
									className={`bar${hover === i ? " active" : ""}`}
									d={`M${x},${height} V${height - barHeight + 4} a4,4 0 0 1 4,-4 H${x + bar - 4} a4,4 0 0 1 4,4 V${height} Z`}
								/>
							) : null}
							{i % 6 === 0 ? (
								<text x={x} y={height + 16} className="tick">
									{hourLabel(h.hour)}
								</text>
							) : null}
						</g>
					)
				})}
				<text x={width} y={12} textAnchor="end" className="tick">
					max {max}/h
				</text>
			</svg>
		</div>
	)
}

const StatePanel = ({
	title,
	rows,
	empty,
	icon,
}: {
	title: string
	rows: ReadonlyArray<{ state: string; count: number }>
	empty: string
	icon: typeof Route
}) => (
	<section className="panel">
		<div>
			<h2 className="panel-title">{title}</h2>
			<p className="panel-sub">Last 24 hours</p>
		</div>
		{rows.length === 0 ? (
			<Note icon={icon}>{empty}</Note>
		) : (
			<ul className="state-list">
				{rows.map((r) => (
					<li key={r.state}>
						<Badge value={r.state} />
						<span className="count">{number.format(r.count)}</span>
					</li>
				))}
			</ul>
		)}
	</section>
)

const Overview = () => {
	const [table, setTable] = useState(false)
	const overview = useQuery({ ...orpc.dashboard.overview.queryOptions(), refetchInterval: REFRESH_MS })
	const status = useStatus()
	const environment = status.data?.environment
	const head = (aside?: ReactNode) => (
		<PageHead title="Overview" description={`Gateway health across all projects${environment ? ` in ${environment}` : ""}`} aside={aside} />
	)
	if (overview.isPending)
		return (
			<div className="page">
				{head()}
				<Loading what="overview" />
			</div>
		)
	if (overview.isError)
		return (
			<div className="page">
				{head()}
				<Failed error={overview.error} />
			</div>
		)
	const o = overview.data
	const events = Object.fromEntries(o.events24h.map((e) => [e.state, e.count]))
	const deliveries = Object.fromEntries(o.deliveries24h.map((d) => [d.state, d.count]))
	const eventsTotal = o.events24h.reduce((sum, e) => sum + e.count, 0)
	const sourcesTotal = o.sources.reduce((s, p) => s + p.count, 0)
	const overdueSeconds = Math.round(o.oldestDueAgeMs / 1000)
	return (
		<div className="page">
			{head(
				<div className="updated">
					<span className="dot" aria-hidden="true" />
					Updated {new Date(o.generatedAt).toLocaleTimeString()} · refreshes every {REFRESH_MS / 1000}s
				</div>,
			)}
			<div className="kpis">
				<Metric label="Projects (apps)" value={o.applications} note={`${o.organizations} organizations`} />
				<Metric
					label="Provider sources"
					value={sourcesTotal}
					note={o.sources.map((s) => `${s.provider} ${s.count}`).join(" · ") || "None yet"}
				/>
				<Metric
					label="Active subscriptions"
					value={o.activeSubscriptions}
					note={o.activeSubscriptions > 0 ? "Delivering to projects" : "No active subscriptions"}
				/>
				<Metric label="Events, 24h" value={eventsTotal} note={`${events.routed ?? 0} routed · ${events.quarantined ?? 0} quarantined`} />
				<Metric label="Delivered, 24h" value={deliveries.delivered ?? 0} note={`${deliveries.retrying ?? 0} retrying`} />
				<Metric
					label="Dead letters"
					value={o.deadLetters}
					note={o.deadLetters > 0 ? "Retry budget exhausted" : "None"}
					{...(o.deadLetters > 0 ? { tone: "danger" as const, flag: "Needs attention" } : {})}
				/>
				<Metric
					label="Open work"
					value={o.openWork}
					note={overdueSeconds > 0 ? `Oldest due ${overdueSeconds}s ago` : "Nothing overdue"}
					{...(o.oldestDueAgeMs > 600_000 ? { tone: "warning" as const, flag: "Behind" } : {})}
				/>
				<Metric
					label="Open circuit breakers"
					value={o.openBreakers}
					note={o.openBreakers > 0 ? "Some destinations paused" : "All destinations closed"}
					{...(o.openBreakers > 0 ? { tone: "warning" as const, flag: "Check destinations" } : {})}
				/>
			</div>
			<section className="panel">
				<div className="panel-head">
					<div>
						<h2 className="panel-title">Events received</h2>
						<p className="panel-sub">Last 24 hours · hourly</p>
					</div>
					{eventsTotal > 0 ? (
						<button type="button" className="btn btn-ghost" onClick={() => setTable(!table)}>
							{table ? "Show chart" : "Show table"}
						</button>
					) : null}
				</div>
				{eventsTotal === 0 ? (
					<EmptyState icon={Activity} title="No events in the last 24 hours" text="Incoming webhooks will show up here as hourly bars." />
				) : (
					<HourlyChart hours={o.hourly} table={table} />
				)}
			</section>
			<div className="row-2">
				<StatePanel title="Events by routing state" rows={o.events24h} empty="No events in the last 24 hours." icon={Route} />
				<StatePanel title="Deliveries by state" rows={o.deliveries24h} empty="No deliveries in the last 24 hours." icon={Send} />
			</div>
		</div>
	)
}

// ---- projects --------------------------------------------------------------------------------------------

const Projects = () => {
	const projects = useQuery({ ...orpc.dashboard.projects.queryOptions(), refetchInterval: REFRESH_MS })
	const organizations = new Set(projects.data?.map((p) => p.organization))
	const head = (
		<PageHead
			title="Projects"
			description={
				projects.data
					? `${projects.data.length} projects across ${organizations.size} organizations · each project subscribes to a shared provider webhook`
					: "Projects subscribed to shared provider webhooks"
			}
		/>
	)
	if (projects.isPending)
		return (
			<div className="page">
				{head}
				<Loading what="projects" />
			</div>
		)
	if (projects.isError)
		return (
			<div className="page">
				{head}
				<Failed error={projects.error} />
			</div>
		)
	return (
		<div className="page">
			{head}
			{projects.data.length === 0 ? (
				<EmptyState icon={Unplug} title="No projects yet" text="Connect a project to a provider source to start delivering events.">
					<Link to="/connect" className="link">
						<Plus size={14} aria-hidden="true" /> Connect project
					</Link>
				</EmptyState>
			) : (
				<div className="project-grid">
					{projects.data.map((p) => {
						const ownership = p.ownership.length ? p.ownership.map((o) => `${label(o.kind)}: ${o.count}`).join(" · ") : "none"
						return (
							<article key={p.appId} className="panel project">
								<header className="project-head">
									<div>
										<h2 className="panel-title">{p.slug}</h2>
										<p className="project-meta">
											{p.organization} · {p.environment} · last delivery {ago(p.lastDeliveryAt)}
										</p>
									</div>
									<Badge value={p.status} />
								</header>
								<div className="metrics-strip">
									<div>
										<strong>
											{p.activeSubscriptions}/{p.subscriptions}
										</strong>
										<span>Subscriptions active</span>
									</div>
									<div>
										<strong>{number.format(p.delivered24h)}</strong>
										<span>Delivered (24h)</span>
									</div>
									<div className={p.failing > 0 ? "warning" : ""}>
										<strong>{p.failing}</strong>
										<span>Retrying</span>
									</div>
									<div className={p.deadLetters > 0 ? "danger" : ""}>
										<strong>{p.deadLetters}</strong>
										<span>Dead letters</span>
									</div>
								</div>
								{p.subscriptionList.length === 0 ? (
									<div className="unconfigured">
										<Unplug size={20} aria-hidden="true" />
										<strong>No subscriptions or destinations yet</strong>
										<p>Connect a provider source to start receiving events.</p>
										<Link to="/connect" className="link">
											<Plus size={14} aria-hidden="true" /> Add subscription
										</Link>
									</div>
								) : (
									<>
										<section className="section">
											<h3 className="eyebrow">
												{p.subscriptionList.length > 1 ? `Subscriptions (${p.subscriptionList.length})` : "Subscription"}
											</h3>
											{p.subscriptionList.map((s) => (
												<div key={s.id} className="sub-block">
													<div className="sub-head">
														<ProviderIcon provider={s.provider} small />
														<div className="cell-stack">
															<span className="cell-strong">{s.provider}</span>
															<span className="cell-mono">{s.source}</span>
														</div>
														<Badge value={s.enabled ? "active" : "disabled"} />
													</div>
													<dl className="kv">
														<dt>Destination</dt>
														<dd>{s.url}</dd>
														<dt>Event types</dt>
														<dd>{compactTypes(s.eventTypes)}</dd>
													</dl>
												</div>
											))}
										</section>
										{p.destinations.length > 0 ? (
											<section className="section">
												<h3 className="eyebrow">{p.destinations.length > 1 ? "Destinations" : "Destination"}</h3>
												{p.destinations.map((d) => (
													<div key={d.host} className="dest">
														<Globe size={16} aria-hidden="true" />
														<div className="cell-stack">
															<span>{d.host}</span>
															<span className="muted">
																{d.enabled ? "Enabled" : "Paused"} · {d.maxConcurrency} concurrent · {d.ratePerSecond}/s
															</span>
														</div>
														<Badge value={d.breaker}>circuit {label(d.breaker)}</Badge>
													</div>
												))}
											</section>
										) : null}
									</>
								)}
								<footer className="project-foot">
									<span>Ownership bindings · {ownership}</span>
									<Link to="/deliveries" search={{ appId: p.appId }} className="link">
										View deliveries <ArrowRight size={14} aria-hidden="true" />
									</Link>
								</footer>
							</article>
						)
					})}
				</div>
			)}
		</div>
	)
}

// ---- sources ---------------------------------------------------------------------------------------------

const Sources = () => {
	const sources = useQuery({ ...orpc.dashboard.sources.queryOptions(), refetchInterval: REFRESH_MS })
	const status = useStatus()
	const base = status.data?.publicBaseUrl ?? undefined
	const head = (
		<PageHead
			title="Sources"
			description={
				sources.data
					? `${sources.data.length} provider sources · one webhook endpoint each, shared by every subscribed project`
					: "Shared webhook endpoints for provider events"
			}
		/>
	)
	if (sources.isPending)
		return (
			<div className="page">
				{head}
				<Loading what="sources" />
			</div>
		)
	if (sources.isError)
		return (
			<div className="page">
				{head}
				<Failed error={sources.error} />
			</div>
		)
	return (
		<div className="page">
			{head}
			{sources.data.length === 0 ? (
				<EmptyState
					icon={Webhook}
					title="No provider sources yet"
					text="Create one with gw:bootstrap, then register its URL with the provider."
				/>
			) : (
				<div className="table-wrap">
					<table className="table">
						<thead>
							<tr>
								<th>Provider</th>
								<th>Ingress URL</th>
								<th>Organization · env</th>
								<th>State</th>
								<th className="num">Apps</th>
								<th className="num">Events 24h</th>
								<th className="num">Quarantined 24h</th>
								<th className="num">Last event</th>
							</tr>
						</thead>
						<tbody>
							{sources.data.map((s) => {
								const path = `/hooks/${s.provider}/${s.publicId}`
								const url = base ? `${base}${path}` : path
								return (
									<tr key={s.publicId}>
										<td>
											<div className="provider">
												<ProviderIcon provider={s.provider} />
												<div className="cell-stack">
													<span className="cell-strong">{s.provider}</span>
													<span className="muted">{s.account}</span>
												</div>
											</div>
										</td>
										<td>
											<div className="copy-cell">
												<div className="cell-stack">
													<span className="mono">{s.publicId}</span>
													<span className="cell-mono muted">/hooks/{s.provider}/</span>
												</div>
												<CopyIcon text={url} what={base ? "ingress URL" : "ingress path"} />
											</div>
										</td>
										<td className="secondary">
											{s.organization} · {s.environment}
										</td>
										<td>
											<Badge value={s.status} />
										</td>
										<td className="num mono">{s.subscribers}</td>
										<td className="num mono">{s.events24h}</td>
										<td className={`num mono${s.quarantined24h > 0 ? " warn" : ""}`}>{s.quarantined24h}</td>
										<td className="num secondary" title={time(s.lastEventAt)}>
											{ago(s.lastEventAt)}
										</td>
									</tr>
								)
							})}
						</tbody>
					</table>
				</div>
			)}
		</div>
	)
}

// ---- events ----------------------------------------------------------------------------------------------

const ROUTING = ["routed", "pending", "unresolved", "quarantined", "ignored"]
const PROVIDERS = ["resend", "elevenlabs", "github"]

const Events = () => {
	const search = useSearch({ from: "/events" })
	const navigate = useNavigate({ from: "/events" })
	const current = search.state ?? ""
	// Fetch every state once (bounded server-side) so the tabs can show counts; filter by state locally.
	const events = useQuery({
		...orpc.dashboard.events.queryOptions({ input: search.provider ? { provider: search.provider } : {} }),
		refetchInterval: REFRESH_MS,
	})
	const counts = countBy(events.data ?? [], (e) => e.state)
	const rows = (events.data ?? []).filter((e) => !current || e.state === current)
	return (
		<div className="page tight">
			<PageHead title="Events" description="Recent webhooks received from provider sources and how they were routed" />
			<div className="toolbar">
				<StateTabs
					states={tabStates(ROUTING, counts, current)}
					counts={counts}
					total={events.data?.length ?? 0}
					current={current}
					onChange={(state) => navigate({ search: { ...search, state: state || undefined } })}
				/>
				<label className="select-pill">
					Provider
					<select
						value={search.provider ?? ""}
						onChange={(e) => navigate({ search: { ...search, provider: e.target.value || undefined } })}
					>
						<option value="">All</option>
						{PROVIDERS.map((p) => (
							<option key={p} value={p}>
								{p}
							</option>
						))}
					</select>
					<ChevronDown size={14} aria-hidden="true" />
				</label>
			</div>
			{events.isPending ? (
				<Loading what="events" />
			) : events.isError ? (
				<Failed error={events.error} />
			) : rows.length === 0 ? (
				<EmptyState icon={Activity} title="No events match" text="Events appear here as providers send webhooks to a source." />
			) : (
				<div className="table-wrap">
					<table className="table">
						<thead>
							<tr>
								<th>Received</th>
								<th>Provider</th>
								<th>Type</th>
								<th>Routing</th>
								<th>Reason</th>
								<th className="num">Delivered</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((e) => (
								<tr key={e.id}>
									<td className="secondary" title={time(e.receivedAt)}>
										{ago(e.receivedAt)}
									</td>
									<td className="cell-strong">{e.provider}</td>
									<td className={`cell-mono${e.type ? "" : " muted"}`}>{e.type ?? "— (no type)"}</td>
									<td>
										<Badge value={e.state} />
									</td>
									<td className={e.reason ? "secondary" : "muted"}>{e.reason ? sentence(e.reason) : "—"}</td>
									<td className={`num mono${e.deliveries === 0 ? " muted" : e.delivered < e.deliveries ? " warn" : ""}`}>
										{e.delivered}/{e.deliveries}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</div>
	)
}

// ---- deliveries ------------------------------------------------------------------------------------------

const Attempts = ({ deliveryId }: { deliveryId: string }) => {
	const attempts = useQuery({ ...orpc.dashboard.attempts.queryOptions({ input: { deliveryId } }), refetchInterval: REFRESH_MS })
	if (attempts.isPending) return <Loading what="attempts" />
	if (attempts.isError) return <Failed error={attempts.error} />
	if (attempts.data.length === 0) return <p className="muted">No attempts yet.</p>
	return (
		<ol className="timeline">
			{attempts.data.map((a) => (
				<li key={`${a.cycle}-${a.attempt}`}>
					<strong>
						Cycle {a.cycle} · attempt {a.attempt}
					</strong>
					<Badge value={a.outcome ? (a.outcome === "retryable" ? "retrying" : a.outcome) : "processing"} />
					<span className="when">
						{time(a.startedAt)} · {a.httpStatus ? `HTTP ${a.httpStatus}` : (a.errorCode ?? "in flight")}
						{a.elapsedMs !== null ? ` · ${a.elapsedMs} ms` : ""}
					</span>
				</li>
			))}
		</ol>
	)
}

const DELIVERY = ["delivered", "retrying", "pending", "processing", "dead_letter", "cancelled"]

const Deliveries = () => {
	const search = useSearch({ from: "/deliveries" })
	const navigate = useNavigate({ from: "/deliveries" })
	const [open, setOpen] = useState<string | undefined>(undefined)
	const current = search.state ?? ""
	const deliveries = useQuery({
		...orpc.dashboard.deliveries.queryOptions({ input: search.appId ? { appId: search.appId } : {} }),
		refetchInterval: REFRESH_MS,
	})
	const counts = countBy(deliveries.data ?? [], (d) => d.state)
	const rows = (deliveries.data ?? []).filter((d) => !current || d.state === current)
	return (
		<div className="page tight">
			<PageHead title="Deliveries" description="Recent attempts to deliver events to project destinations" />
			<div className="toolbar">
				<StateTabs
					states={tabStates(DELIVERY, counts, current)}
					counts={counts}
					total={deliveries.data?.length ?? 0}
					current={current}
					onChange={(state) => navigate({ search: { ...search, state: state || undefined } })}
				/>
				{search.appId ? (
					<button type="button" className="btn btn-ghost" onClick={() => navigate({ search: { ...search, appId: undefined } })}>
						Showing one project · show all
					</button>
				) : null}
			</div>
			{deliveries.isPending ? (
				<Loading what="deliveries" />
			) : deliveries.isError ? (
				<Failed error={deliveries.error} />
			) : rows.length === 0 ? (
				<EmptyState
					icon={Send}
					title="No deliveries match"
					text="Deliveries appear once a routed event matches a project's subscription."
				/>
			) : (
				<div className="table-wrap">
					<table className="table">
						<thead>
							<tr>
								<th>Created</th>
								<th>Project</th>
								<th>Event type</th>
								<th>Destination</th>
								<th>State</th>
								<th className="num">Attempts</th>
								<th>Last error</th>
								<th>
									<span className="sr-only">Attempts detail</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((d) => {
								const expanded = open === d.id
								const danger = d.state === "dead_letter"
								return (
									<Fragment key={d.id}>
										<tr className="clickable" onClick={() => setOpen(expanded ? undefined : d.id)}>
											<td className="secondary" title={time(d.createdAt)}>
												{ago(d.createdAt)}
											</td>
											<td className="cell-strong">{d.app}</td>
											<td className="cell-mono">{d.eventType ?? "—"}</td>
											<td className="secondary wrap">{d.host}</td>
											<td>
												<Badge value={d.state} />
											</td>
											<td className={`num mono${danger ? " danger" : ""}`}>
												{d.attempts}
												{d.cycle > 1 ? <span className="muted"> · cycle {d.cycle}</span> : null}
											</td>
											<td className={d.lastError ? (danger ? "danger" : "secondary") : "muted"}>
												{d.lastError ? sentence(d.lastError) : danger ? "Retry budget exhausted" : "—"}
											</td>
											<td>
												<button
													type="button"
													className="copy-icon"
													aria-expanded={expanded}
													aria-label={expanded ? "Hide attempts" : "Show attempts"}
													onClick={(event) => {
														event.stopPropagation()
														setOpen(expanded ? undefined : d.id)
													}}
												>
													{expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
												</button>
											</td>
										</tr>
										{expanded ? (
											<tr className="expanded">
												<td colSpan={8}>
													<div className="cell-mono muted">webhook-id {d.id}</div>
													<Attempts deliveryId={d.id} />
												</td>
											</tr>
										) : null}
									</Fragment>
								)
							})}
						</tbody>
					</table>
				</div>
			)}
		</div>
	)
}

// ---- audit -----------------------------------------------------------------------------------------------

/** "dashboard:Elvin" → { name: "Elvin", via: "dashboard" }. */
const actorOf = (actor: string) =>
	actor.startsWith("dashboard:") ? { name: actor.slice(10), via: "dashboard" } : { name: actor, via: undefined }
const targetOf = (target: string) => {
	const at = target.indexOf(":")
	return at > 0 ? { kind: target.slice(0, at + 1), id: target.slice(at + 1) } : { kind: "", id: target }
}

const Audit = () => {
	const [term, setTerm] = useState("")
	const audit = useQuery({ ...orpc.dashboard.audit.queryOptions(), refetchInterval: REFRESH_MS })
	const needle = term.trim().toLowerCase()
	const rows = (audit.data ?? []).filter((row) =>
		[row.actor, row.action, row.target].some((value) => value?.toLowerCase().includes(needle)),
	)
	return (
		<div className="page tight">
			<PageHead title="Audit log" description="Every change to sources, subscriptions, destinations and credentials" />
			<div className="toolbar">
				<label className="search">
					<Search size={16} aria-hidden="true" />
					<span className="sr-only">Search audit log</span>
					<input type="search" placeholder="Search actor, action or target" value={term} onChange={(e) => setTerm(e.target.value)} />
				</label>
				<span className="muted" style={{ fontSize: 12 }}>
					{needle ? `${rows.length} of ${audit.data?.length ?? 0} entries` : `Latest ${audit.data?.length ?? 0} entries`}
				</span>
			</div>
			{audit.isPending ? (
				<Loading what="audit log" />
			) : audit.isError ? (
				<Failed error={audit.error} />
			) : rows.length === 0 ? (
				<EmptyState icon={Search} title={needle ? "No entries match" : "No audited actions yet"} />
			) : (
				<div className="table-wrap">
					<table className="table">
						<thead>
							<tr>
								<th>When</th>
								<th>Actor</th>
								<th>Action</th>
								<th>Target</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((a, i) => {
								const actor = actorOf(a.actor)
								const target = targetOf(a.target)
								return (
									<tr key={`${a.at}-${i}`}>
										<td className="secondary" title={time(a.at)}>
											{ago(a.at)}
										</td>
										<td>
											<div className="actor">
												<span className="avatar" aria-hidden="true">
													{actor.name.charAt(0).toUpperCase()}
												</span>
												<span className="cell-strong">{actor.name}</span>
												{actor.via ? <Badge>{actor.via}</Badge> : null}
											</div>
										</td>
										<td>
											<span className="action-chip">{a.action}</span>
										</td>
										<td className="cell-mono wrap">
											<span className="muted">{target.kind}</span>
											{target.id}
										</td>
									</tr>
								)
							})}
						</tbody>
					</table>
				</div>
			)}
		</div>
	)
}

// ---- shell and routes ------------------------------------------------------------------------------------

const NAV = [
	["/", "Overview"],
	["/projects", "Projects"],
	["/sources", "Sources"],
	["/events", "Events"],
	["/deliveries", "Deliveries"],
	["/audit", "Audit"],
] as const

const Shell = () => {
	const status = useStatus()
	return (
		<>
			<header className="topbar">
				<div className="topbar-left">
					<Link to="/" className="brand">
						<span className="brand-logo" aria-hidden="true">
							<Webhook size={16} />
						</span>
						<span className="brand-name">Webhook Gateway</span>
						<EnvBadge environment={status.data?.environment} />
					</Link>
					<nav className="nav" aria-label="Gateway">
						{NAV.map(([to, name]) => (
							<Link key={to} to={to} activeOptions={{ exact: true, includeSearch: false }} activeProps={{ className: "active" }}>
								{name}
							</Link>
						))}
					</nav>
				</div>
				<div className="topbar-right">
					<ThemeToggle />
					<Link to="/connect" className="connect-cta" aria-label="Connect project">
						<Plus size={16} aria-hidden="true" />
						<span className="label">Connect project</span>
					</Link>
				</div>
			</header>
			<main>
				<Outlet />
			</main>
		</>
	)
}

const text = (value: unknown) => (typeof value === "string" && value.length > 0 && value.length < 100 ? value : undefined)
const rootRoute = createRootRoute({ component: Shell })
const routeTree = rootRoute.addChildren([
	createRoute({ getParentRoute: () => rootRoute, path: "/", component: Overview }),
	createRoute({ getParentRoute: () => rootRoute, path: "/projects", component: Projects }),
	createRoute({ getParentRoute: () => rootRoute, path: "/sources", component: Sources }),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/events",
		component: Events,
		validateSearch: (s: Record<string, unknown>): { state?: string | undefined; provider?: string | undefined } => ({
			state: text(s.state),
			provider: text(s.provider),
		}),
	}),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/deliveries",
		component: Deliveries,
		validateSearch: (s: Record<string, unknown>): { state?: string | undefined; appId?: string | undefined } => ({
			state: text(s.state),
			appId: text(s.appId),
		}),
	}),
	createRoute({ getParentRoute: () => rootRoute, path: "/audit", component: Audit }),
	createRoute({ getParentRoute: () => rootRoute, path: "/connect", component: ConnectProject }),
])
const router = createRouter({ routeTree })
declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router
	}
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 5_000 } } })
createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>
	</StrictMode>,
)
