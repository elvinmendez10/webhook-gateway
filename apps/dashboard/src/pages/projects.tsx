import { useQuery } from "@tanstack/react-query"
import { Link, useNavigate, useSearch } from "@tanstack/react-router"
import { ArrowRight, Globe, Plus, Unplug } from "lucide-react"
import { orpc, type Project, REFRESH_MS } from "../api.ts"
import { ago, Badge, EmptyState, Failed, label, Loading, number, PageHead, ProviderIcon, SearchField, Segmented } from "../ui.tsx"

/** active, degraded (retrying or a paused destination) or needs replay (dead letters); other statuses as stored. */
const healthOf = (p: Project) => {
	if (p.status !== "active") return p.status
	if (p.deadLetters > 0) return "needs_replay"
	if (p.failing > 0 || p.destinations.some((d) => d.breaker !== "closed" || !d.enabled)) return "degraded"
	return "active"
}
const BREAKER: Record<string, string> = { closed: "Closed", open: "Open", half_open: "Half open" }

const ProjectCard = ({ p }: { p: Project }) => {
	const subscription = p.subscriptionList[0]
	const sources = new Set(p.subscriptionList.map((s) => s.source))
	const destination = p.destinations[0]
	const bindings = p.ownership.length ? p.ownership.map((o) => `${label(o.kind)}: ${o.count}`).join(" · ") : "none"
	return (
		<article className="panel project">
			<header className="project-head">
				<div className="project-title">
					<h2>{p.slug}</h2>
					<p>
						{p.organization} · last delivery {ago(p.lastDeliveryAt)}
					</p>
				</div>
				<Badge value={healthOf(p)} />
			</header>
			<div className="project-metrics">
				<div>
					<strong>
						{p.activeSubscriptions}/{p.subscriptions}
					</strong>
					<span>Subs</span>
				</div>
				<div>
					<strong>{number.format(p.delivered24h)}</strong>
					<span>Delivered</span>
				</div>
				<div>
					<strong className={p.failing > 0 ? "tone-warning" : ""}>{number.format(p.failing)}</strong>
					<span>Retrying</span>
				</div>
				<div>
					<strong className={p.deadLetters > 0 ? "tone-danger" : ""}>{number.format(p.deadLetters)}</strong>
					<span>Dead</span>
				</div>
			</div>
			{subscription ? (
				<>
					<div className="project-row">
						<ProviderIcon provider={subscription.provider} />
						<div className="cell-stack">
							<span className="cell-strong">{subscription.provider}</span>
							<span className="cell-mono muted truncate" title={subscription.source}>
								{subscription.source}
							</span>
						</div>
						<span className="row-aside">
							{sources.size > 1
								? `+${sources.size - 1} source${sources.size > 2 ? "s" : ""}`
								: subscription.eventTypes.includes("*")
									? "All event types"
									: `${subscription.eventTypes.length} event type${subscription.eventTypes.length === 1 ? "" : "s"}`}
						</span>
					</div>
					{destination ? (
						<div className="project-row">
							<span className="icon-box" aria-hidden="true">
								<Globe size={16} />
							</span>
							<div className="cell-stack">
								<span className="cell-strong truncate" title={destination.host}>
									{destination.host}
								</span>
								<span className="muted small">
									{destination.enabled
										? `${destination.maxConcurrency} concurrent · ${destination.ratePerSecond}/s`
										: "Paused after 401/403"}
									{p.destinations.length > 1 ? ` · +${p.destinations.length - 1} more` : ""}
								</span>
							</div>
							<span className="circuit">
								<span
									className={`status-dot${destination.breaker === "closed" ? "" : destination.breaker === "open" ? " danger" : " warning"}`}
								/>
								{BREAKER[destination.breaker] ?? label(destination.breaker)}
							</span>
						</div>
					) : null}
				</>
			) : (
				<div className="unconfigured">
					<Unplug size={18} aria-hidden="true" />
					<span>No subscriptions or destinations yet.</span>
					<Link to="/connect" className="link">
						<Plus size={14} aria-hidden="true" /> Add subscription
					</Link>
				</div>
			)}
			<footer className="project-foot">
				<span>Bindings · {bindings}</span>
				<Link to="/deliveries" search={{ app: p.slug }} className="link">
					View deliveries <ArrowRight size={14} aria-hidden="true" />
				</Link>
			</footer>
		</article>
	)
}

export const Projects = () => {
	const search = useSearch({ from: "/projects" })
	const navigate = useNavigate({ from: "/projects" })
	const projects = useQuery({ ...orpc.dashboard.projects.queryOptions(), refetchInterval: REFRESH_MS })
	const organizations = [...new Set((projects.data ?? []).map((p) => p.organization))].toSorted()
	const org = search.org && organizations.includes(search.org) ? search.org : ""
	const needle = (search.q ?? "").trim().toLowerCase()
	const rows = (projects.data ?? []).filter(
		(p) =>
			(!org || p.organization === org) &&
			(!needle ||
				[p.slug, p.organization, ...p.destinations.map((d) => d.host), ...p.subscriptionList.map((s) => s.source)].some((v) =>
					v.toLowerCase().includes(needle),
				)),
	)
	const aside = (
		<>
			{organizations.length > 1 ? (
				<Segmented
					label="Organization"
					options={[["", "All"] as const, ...organizations.map((o) => [o, o] as const)]}
					value={org}
					onChange={(value) => navigate({ search: { ...search, org: value || undefined } })}
				/>
			) : null}
			<SearchField
				className="w-240"
				placeholder="Filter projects"
				value={search.q ?? ""}
				onChange={(value) => navigate({ search: { ...search, q: value || undefined }, replace: true })}
			/>
		</>
	)
	const description = projects.data
		? `${projects.data.length} project${projects.data.length === 1 ? "" : "s"} across ${organizations.length} organization${organizations.length === 1 ? "" : "s"} · each project subscribes to a shared provider webhook`
		: "Projects subscribed to shared provider webhooks"
	return (
		<div className="page">
			<PageHead title="Projects" description={description} aside={aside} />
			{projects.isPending ? (
				<Loading what="projects" />
			) : projects.isError ? (
				<Failed error={projects.error} />
			) : projects.data.length === 0 ? (
				<EmptyState icon={Unplug} title="No projects yet" text="Connect a project to a provider source to start delivering events.">
					<Link to="/connect" className="link">
						<Plus size={14} aria-hidden="true" /> Connect project
					</Link>
				</EmptyState>
			) : rows.length === 0 ? (
				<EmptyState icon={Unplug} title="No projects match" text="Try another organization or filter." />
			) : (
				<div className="project-grid">
					{rows.map((p) => (
						<ProjectCard key={p.appId} p={p} />
					))}
				</div>
			)}
		</div>
	)
}
