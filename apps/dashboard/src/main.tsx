import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider, useNavigate, useSearch } from "@tanstack/react-router"
import { Fragment, StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"
import { orpc, REFRESH_MS } from "./api.ts"
import { ConnectProject } from "./connect.tsx"

// ---- small helpers ---------------------------------------------------------------------------------------

const number = new Intl.NumberFormat()
const ago = (iso: string | null) => {
	if (!iso) return "never"
	const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000)
	if (seconds < 60) return `${seconds}s ago`
	if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`
	if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`
	return `${Math.round(seconds / 86_400)}d ago`
}
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—")
const short = (id: string) => id.slice(0, 8)

/** Status words always carry a text label; color only reinforces it. */
const TONE: Record<string, "good" | "warning" | "critical" | "neutral"> = {
	routed: "good",
	delivered: "good",
	active: "good",
	closed: "good",
	pending: "neutral",
	processing: "neutral",
	ignored: "neutral",
	cancelled: "neutral",
	retrying: "warning",
	half_open: "warning",
	unresolved: "warning",
	deprecated: "warning",
	suspended: "warning",
	quarantined: "critical",
	dead_letter: "critical",
	open: "critical",
	disabled: "critical",
}
const Badge = ({ value }: { value: string }) => (
	<span className={`badge badge-${TONE[value] ?? "neutral"}`}>{value.replaceAll("_", " ")}</span>
)

const Loading = ({ what }: { what: string }) => <p className="muted">Loading {what}…</p>
const Failed = ({ error }: { error: unknown }) => (
	<p className="error" role="alert">
		Could not load data: {error instanceof Error ? error.message : "management API unavailable"}. Retrying automatically.
	</p>
)
const Empty = ({ children }: { children: string }) => <p className="muted">{children}</p>

const Tile = ({ label, value, hint, tone }: { label: string; value: string | number; hint?: string; tone?: "critical" | "warning" }) => (
	<div className={`tile ${tone ? `tile-${tone}` : ""}`}>
		<div className="tile-label">{label}</div>
		<div className="tile-value">{typeof value === "number" ? number.format(value) : value}</div>
		{hint ? <div className="tile-hint">{hint}</div> : null}
	</div>
)

// ---- overview --------------------------------------------------------------------------------------------

const hourLabel = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit" })

type Hour = { readonly hour: string; readonly events: number; readonly delivered: number; readonly failed: number }

/** 24 hourly bars, one series (events received). Hover a bar for its exact numbers; a table view is provided. */
const HourlyChart = ({ hours }: { hours: ReadonlyArray<Hour> }) => {
	const [table, setTable] = useState(false)
	const [hover, setHover] = useState<number | undefined>(undefined)
	const max = Math.max(1, ...hours.map((h) => h.events))
	const width = 720
	const height = 160
	const gap = 2
	const bar = (width - gap * (hours.length - 1)) / hours.length
	const active = hover === undefined ? undefined : hours[hover]
	return (
		<section className="card">
			<header className="card-head">
				<h2>Events received, last 24 hours</h2>
				<button type="button" className="link-button" onClick={() => setTable(!table)}>
					{table ? "Show chart" : "Show table"}
				</button>
			</header>
			{table ? (
				<table>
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
			) : (
				<div className="chart">
					<div className="chart-tooltip" aria-live="polite">
						{active
							? `${time(active.hour)} · ${active.events} events · ${active.delivered} delivered · ${active.failed} failed attempts`
							: "Hover a bar for details"}
					</div>
					<svg viewBox={`0 0 ${width} ${height + 20}`} role="img" aria-label="Events received per hour">
						<line x1="0" x2={width} y1={height} y2={height} className="axis" />
						{hours.map((h, i) => {
							const x = i * (bar + gap)
							const barHeight = (h.events / max) * (height - 8)
							return (
								<g key={h.hour} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(undefined)}>
									{/* Hit target is the whole column, larger than the mark. */}
									<rect x={x} y={0} width={bar} height={height} fill="transparent" />
									{h.events > 0 ? (
										<path
											className={`bar ${hover === i ? "bar-active" : ""}`}
											d={`M${x},${height} V${height - barHeight + 4} a4,4 0 0 1 4,-4 H${x + bar - 4} a4,4 0 0 1 4,4 V${height} Z`}
										/>
									) : null}
									{i % 6 === 0 ? (
										<text x={x} y={height + 15} className="tick">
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
			)}
		</section>
	)
}

const Overview = () => {
	const overview = useQuery({ ...orpc.dashboard.overview.queryOptions(), refetchInterval: REFRESH_MS })
	if (overview.isPending) return <Loading what="overview" />
	if (overview.isError) return <Failed error={overview.error} />
	const o = overview.data
	const events = Object.fromEntries(o.events24h.map((e) => [e.state, e.count]))
	const deliveries = Object.fromEntries(o.deliveries24h.map((d) => [d.state, d.count]))
	const eventsTotal = o.events24h.reduce((sum, e) => sum + e.count, 0)
	return (
		<>
			<div className="tiles">
				<Tile label="Projects (apps)" value={o.applications} hint={`${o.organizations} organizations`} />
				<Tile
					label="Provider sources"
					value={o.sources.reduce((s, p) => s + p.count, 0)}
					hint={o.sources.map((s) => `${s.provider} ${s.count}`).join(" · ")}
				/>
				<Tile label="Active subscriptions" value={o.activeSubscriptions} />
				<Tile label="Events, 24h" value={eventsTotal} hint={`${events.routed ?? 0} routed · ${events.quarantined ?? 0} quarantined`} />
				<Tile label="Delivered, 24h" value={deliveries.delivered ?? 0} hint={`${deliveries.retrying ?? 0} retrying`} />
				<Tile label="Dead letters" value={o.deadLetters} {...(o.deadLetters > 0 ? { tone: "critical" as const } : {})} />
				<Tile
					label="Open work"
					value={o.openWork}
					hint={o.oldestDueAgeMs > 0 ? `oldest due ${Math.round(o.oldestDueAgeMs / 1000)}s` : "nothing overdue"}
					{...(o.oldestDueAgeMs > 600_000 ? { tone: "warning" as const } : {})}
				/>
				<Tile label="Open circuit breakers" value={o.openBreakers} {...(o.openBreakers > 0 ? { tone: "warning" as const } : {})} />
			</div>
			<HourlyChart hours={o.hourly} />
			<div className="grid-2">
				<section className="card">
					<h2>Events by routing state (24h)</h2>
					<StateList rows={o.events24h} empty="No events in the last 24 hours." />
				</section>
				<section className="card">
					<h2>Deliveries by state (24h)</h2>
					<StateList rows={o.deliveries24h} empty="No deliveries in the last 24 hours." />
				</section>
			</div>
			<p className="muted small">
				Updated {time(o.generatedAt)}. Refreshes every {REFRESH_MS / 1000}s.
			</p>
		</>
	)
}

const StateList = ({ rows, empty }: { rows: ReadonlyArray<{ state: string; count: number }>; empty: string }) =>
	rows.length === 0 ? (
		<Empty>{empty}</Empty>
	) : (
		<ul className="state-list">
			{rows.map((r) => (
				<li key={r.state}>
					<Badge value={r.state} />
					<span className="num">{number.format(r.count)}</span>
				</li>
			))}
		</ul>
	)

// ---- projects --------------------------------------------------------------------------------------------

const Projects = () => {
	const projects = useQuery({ ...orpc.dashboard.projects.queryOptions(), refetchInterval: REFRESH_MS })
	if (projects.isPending) return <Loading what="projects" />
	if (projects.isError) return <Failed error={projects.error} />
	if (projects.data.length === 0) return <Empty>No projects registered yet. Use gw:bootstrap and gw:subscribe.</Empty>
	return (
		<div className="projects">
			{projects.data.map((p) => (
				<article key={p.appId} className="card project">
					<header className="card-head">
						<div>
							<h2>{p.slug}</h2>
							<div className="muted small">
								{p.organization} · {p.environment}
							</div>
						</div>
						<Badge value={p.status} />
					</header>
					<div className="project-stats">
						<div>
							<strong>{p.activeSubscriptions}</strong>/{p.subscriptions} subscriptions active
						</div>
						<div>
							<strong>{p.delivered24h}</strong> delivered (24h)
						</div>
						<div className={p.failing > 0 ? "warn-text" : ""}>
							<strong>{p.failing}</strong> retrying
						</div>
						<div className={p.deadLetters > 0 ? "error-text" : ""}>
							<strong>{p.deadLetters}</strong> dead letters
						</div>
						<div>Last delivery {ago(p.lastDeliveryAt)}</div>
					</div>
					<h3>Subscriptions</h3>
					{p.subscriptionList.length === 0 ? (
						<Empty>No subscriptions.</Empty>
					) : (
						<table>
							<thead>
								<tr>
									<th>Provider</th>
									<th>Destination</th>
									<th>Event types</th>
									<th>State</th>
								</tr>
							</thead>
							<tbody>
								{p.subscriptionList.map((s) => (
									<tr key={s.id}>
										<td>
											{s.provider}
											<div className="muted small mono">{s.source}</div>
										</td>
										<td className="mono break">{s.url}</td>
										<td className="small">{s.eventTypes.join(", ") || "—"}</td>
										<td>
											<Badge value={s.enabled ? "active" : "disabled"} />
										</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
					<div className="grid-2 compact">
						<div>
							<h3>Destinations</h3>
							{p.destinations.length === 0 ? (
								<Empty>None approved.</Empty>
							) : (
								<ul className="plain">
									{p.destinations.map((d) => (
										<li key={d.host}>
											<span className="mono break">{d.host}</span> <Badge value={d.breaker} />
											<div className="muted small">
												{d.enabled ? "enabled" : "paused"} · {d.maxConcurrency} concurrent · {d.ratePerSecond}/s
											</div>
										</li>
									))}
								</ul>
							)}
						</div>
						<div>
							<h3>Ownership bindings</h3>
							{p.ownership.length === 0 ? (
								<Empty>None yet.</Empty>
							) : (
								<ul className="plain">
									{p.ownership.map((o) => (
										<li key={o.kind}>
											{o.kind.replaceAll("_", " ")}: <strong>{o.count}</strong>
										</li>
									))}
								</ul>
							)}
						</div>
					</div>
					<Link to="/deliveries" search={{ appId: p.appId }} className="link-button">
						View this project's deliveries →
					</Link>
				</article>
			))}
		</div>
	)
}

// ---- sources ---------------------------------------------------------------------------------------------

const Sources = () => {
	const sources = useQuery({ ...orpc.dashboard.sources.queryOptions(), refetchInterval: REFRESH_MS })
	if (sources.isPending) return <Loading what="sources" />
	if (sources.isError) return <Failed error={sources.error} />
	return (
		<section className="card">
			<h2>Provider sources (one webhook endpoint each)</h2>
			<table>
				<thead>
					<tr>
						<th>Provider</th>
						<th>Source id (ingress URL)</th>
						<th>Organization · env</th>
						<th>State</th>
						<th className="num">Apps subscribed</th>
						<th className="num">Events 24h</th>
						<th className="num">Quarantined 24h</th>
						<th>Last event</th>
					</tr>
				</thead>
				<tbody>
					{sources.data.map((s) => (
						<tr key={s.publicId}>
							<td>
								{s.provider}
								<div className="muted small">{s.account}</div>
							</td>
							<td className="mono">
								/hooks/{s.provider}/{s.publicId}
							</td>
							<td>
								{s.organization} · {s.environment}
							</td>
							<td>
								<Badge value={s.status} />
							</td>
							<td className="num">{s.subscribers}</td>
							<td className="num">{s.events24h}</td>
							<td className={`num ${s.quarantined24h > 0 ? "warn-text" : ""}`}>{s.quarantined24h}</td>
							<td>{ago(s.lastEventAt)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</section>
	)
}

// ---- events ----------------------------------------------------------------------------------------------

const ROUTING = ["", "routed", "pending", "quarantined", "unresolved", "ignored"]
const Events = () => {
	const search = useSearch({ from: "/events" })
	const navigate = useNavigate({ from: "/events" })
	const input = { ...(search.state ? { state: search.state } : {}), ...(search.provider ? { provider: search.provider } : {}) }
	const events = useQuery({ ...orpc.dashboard.events.queryOptions({ input }), refetchInterval: REFRESH_MS })
	return (
		<section className="card">
			<header className="card-head">
				<h2>Recent events</h2>
				<div className="filters">
					<label>
						State{" "}
						<select value={search.state ?? ""} onChange={(e) => navigate({ search: { ...search, state: e.target.value || undefined } })}>
							{ROUTING.map((s) => (
								<option key={s} value={s}>
									{s || "all"}
								</option>
							))}
						</select>
					</label>
					<label>
						Provider{" "}
						<select
							value={search.provider ?? ""}
							onChange={(e) => navigate({ search: { ...search, provider: e.target.value || undefined } })}
						>
							{["", "resend", "elevenlabs", "github"].map((p) => (
								<option key={p} value={p}>
									{p || "all"}
								</option>
							))}
						</select>
					</label>
				</div>
			</header>
			{events.isPending ? (
				<Loading what="events" />
			) : events.isError ? (
				<Failed error={events.error} />
			) : events.data.length === 0 ? (
				<Empty>No events match.</Empty>
			) : (
				<table>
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
						{events.data.map((e) => (
							<tr key={e.id}>
								<td title={time(e.receivedAt)}>{ago(e.receivedAt)}</td>
								<td>{e.provider}</td>
								<td className="mono small">{e.type ?? "—"}</td>
								<td>
									<Badge value={e.state} />
								</td>
								<td className="small">{e.reason?.replaceAll("_", " ") ?? "—"}</td>
								<td className="num">
									{e.delivered}/{e.deliveries}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</section>
	)
}

// ---- deliveries ------------------------------------------------------------------------------------------

const Attempts = ({ deliveryId }: { deliveryId: string }) => {
	const attempts = useQuery({ ...orpc.dashboard.attempts.queryOptions({ input: { deliveryId } }), refetchInterval: REFRESH_MS })
	if (attempts.isPending) return <Loading what="attempts" />
	if (attempts.isError) return <Failed error={attempts.error} />
	if (attempts.data.length === 0) return <Empty>No attempts yet.</Empty>
	return (
		<ol className="timeline">
			{attempts.data.map((a) => (
				<li key={`${a.cycle}-${a.attempt}`}>
					<strong>
						Cycle {a.cycle} · attempt {a.attempt}
					</strong>{" "}
					{a.outcome ? <Badge value={a.outcome === "retryable" ? "retrying" : a.outcome} /> : <Badge value="processing" />}
					<div className="muted small">
						{time(a.startedAt)} · {a.httpStatus ? `HTTP ${a.httpStatus}` : (a.errorCode ?? "in flight")}
						{a.elapsedMs !== null ? ` · ${a.elapsedMs} ms` : ""}
					</div>
				</li>
			))}
		</ol>
	)
}

const DELIVERY = ["", "delivered", "retrying", "pending", "processing", "dead_letter", "cancelled"]
const Deliveries = () => {
	const search = useSearch({ from: "/deliveries" })
	const navigate = useNavigate({ from: "/deliveries" })
	const [open, setOpen] = useState<string | undefined>(undefined)
	const input = { ...(search.state ? { state: search.state } : {}), ...(search.appId ? { appId: search.appId } : {}) }
	const deliveries = useQuery({ ...orpc.dashboard.deliveries.queryOptions({ input }), refetchInterval: REFRESH_MS })
	return (
		<section className="card">
			<header className="card-head">
				<h2>Recent deliveries{search.appId ? " (one project)" : ""}</h2>
				<div className="filters">
					<label>
						State{" "}
						<select value={search.state ?? ""} onChange={(e) => navigate({ search: { ...search, state: e.target.value || undefined } })}>
							{DELIVERY.map((s) => (
								<option key={s} value={s}>
									{s ? s.replaceAll("_", " ") : "all"}
								</option>
							))}
						</select>
					</label>
					{search.appId ? (
						<button type="button" className="link-button" onClick={() => navigate({ search: { ...search, appId: undefined } })}>
							Show all projects
						</button>
					) : null}
				</div>
			</header>
			{deliveries.isPending ? (
				<Loading what="deliveries" />
			) : deliveries.isError ? (
				<Failed error={deliveries.error} />
			) : deliveries.data.length === 0 ? (
				<Empty>No deliveries match.</Empty>
			) : (
				<table>
					<thead>
						<tr>
							<th>Created</th>
							<th>Project</th>
							<th>Event type</th>
							<th>Destination</th>
							<th>State</th>
							<th className="num">Attempts</th>
							<th>Last error</th>
							<th />
						</tr>
					</thead>
					<tbody>
						{deliveries.data.map((d) => (
							<Fragment key={d.id}>
								<tr>
									<td title={time(d.createdAt)}>{ago(d.createdAt)}</td>
									<td>{d.app}</td>
									<td className="mono small">{d.eventType ?? "—"}</td>
									<td className="mono small break">{d.host}</td>
									<td>
										<Badge value={d.state} />
									</td>
									<td className="num">
										{d.attempts}
										{d.cycle > 1 ? <span className="muted small"> (cycle {d.cycle})</span> : null}
									</td>
									<td className="small">{d.lastError?.replaceAll("_", " ") ?? "—"}</td>
									<td>
										<button
											type="button"
											className="link-button"
											onClick={() => setOpen(open === d.id ? undefined : d.id)}
											aria-expanded={open === d.id}
										>
											{open === d.id ? "Hide" : "Attempts"}
										</button>
									</td>
								</tr>
								{open === d.id ? (
									<tr className="expanded">
										<td colSpan={8}>
											<div className="muted small mono">
												delivery {short(d.id)} · webhook-id {d.id}
											</div>
											<Attempts deliveryId={d.id} />
										</td>
									</tr>
								) : null}
							</Fragment>
						))}
					</tbody>
				</table>
			)}
		</section>
	)
}

// ---- audit -----------------------------------------------------------------------------------------------

const Audit = () => {
	const audit = useQuery({ ...orpc.dashboard.audit.queryOptions(), refetchInterval: REFRESH_MS })
	if (audit.isPending) return <Loading what="audit log" />
	if (audit.isError) return <Failed error={audit.error} />
	if (audit.data.length === 0) return <Empty>No audited actions yet.</Empty>
	return (
		<section className="card">
			<h2>Audit log</h2>
			<table>
				<thead>
					<tr>
						<th>When</th>
						<th>Actor</th>
						<th>Action</th>
						<th>Target</th>
					</tr>
				</thead>
				<tbody>
					{audit.data.map((a, i) => (
						<tr key={`${a.at}-${i}`}>
							<td title={time(a.at)}>{ago(a.at)}</td>
							<td>{a.actor}</td>
							<td className="mono small">{a.action}</td>
							<td className="mono small break">{a.target}</td>
						</tr>
					))}
				</tbody>
			</table>
		</section>
	)
}

// ---- shell and routes ------------------------------------------------------------------------------------

const Shell = () => {
	const status = useQuery({ ...orpc.system.status.queryOptions(), refetchInterval: 30_000 })
	return (
		<div className="shell">
			<header className="top">
				<div className="brand">
					Webhook Gateway
					{status.data ? <span className="env">{status.data.environment}</span> : null}
				</div>
				<nav>
					{(
						[
							["/", "Overview"],
							["/projects", "Projects"],
							["/sources", "Sources"],
							["/events", "Events"],
							["/deliveries", "Deliveries"],
							["/audit", "Audit"],
							["/connect", "+ Connect project"],
						] as const
					).map(([to, label]) => (
						<Link key={to} to={to} activeOptions={{ exact: to === "/" }} activeProps={{ className: "active" }}>
							{label}
						</Link>
					))}
				</nav>
			</header>
			<main>
				<Outlet />
			</main>
		</div>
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
