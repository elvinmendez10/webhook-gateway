/** App frame from the design: grouped sidebar with gateway status, and a topbar with breadcrumb, search and actions. */
import { useQuery } from "@tanstack/react-query"
import { Link, Outlet, useLocation, useNavigate } from "@tanstack/react-router"
import { Activity, Blocks, ChevronRight, LayoutGrid, Menu, Plug, Plus, ScrollText, Search, Send, Webhook, X } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { orpc, REFRESH_MS } from "./api.ts"
import { ago, ThemeToggle } from "./ui.tsx"

const NAV: ReadonlyArray<{ readonly group?: string; readonly to: string; readonly name: string; readonly icon: typeof Activity }> = [
	{ to: "/", name: "Overview", icon: LayoutGrid },
	{ group: "Setup", to: "/projects", name: "Projects", icon: Blocks },
	{ to: "/sources", name: "Sources", icon: Plug },
	{ group: "Traffic", to: "/events", name: "Events", icon: Activity },
	{ to: "/deliveries", name: "Deliveries", icon: Send },
	{ group: "Admin", to: "/audit", name: "Audit", icon: ScrollText },
]
const TITLES: Record<string, string> = {
	"/": "Overview",
	"/projects": "Projects",
	"/sources": "Sources",
	"/events": "Events",
	"/deliveries": "Deliveries",
	"/audit": "Audit",
	"/connect": "Connect a project",
}

const Sidebar = ({ onNavigate }: { onNavigate: () => void }) => {
	const status = useQuery({ ...orpc.system.status.queryOptions(), refetchInterval: 30_000 })
	const overview = useQuery({ ...orpc.dashboard.overview.queryOptions({ input: {} }), refetchInterval: REFRESH_MS })
	const deadLetters = overview.data?.deadLetters ?? 0
	const online = overview.isSuccess && !overview.isRefetchError
	const environment = status.data?.environment
	const items: ReactNode[] = []
	for (const item of NAV) {
		if (item.group)
			items.push(
				<div key={`g-${item.group}`} className="nav-group">
					{item.group}
				</div>,
			)
		const Icon = item.icon
		items.push(
			<Link
				key={item.to}
				to={item.to}
				className="nav-item"
				activeOptions={{ exact: true, includeSearch: false }}
				activeProps={{ className: "nav-item active", "aria-current": "page" }}
				onClick={onNavigate}
			>
				<Icon size={16} aria-hidden="true" />
				<span>{item.name}</span>
				{item.to === "/deliveries" && deadLetters > 0 ? (
					<span className="nav-count" title={`${deadLetters} dead letters`}>
						{deadLetters}
					</span>
				) : null}
			</Link>,
		)
	}
	return (
		<>
			<Link to="/" className="brand" onClick={onNavigate}>
				<span className="brand-logo" aria-hidden="true">
					<Webhook size={18} />
				</span>
				<span className="brand-text">
					<span className="brand-name">Webhook Gateway</span>
					<span className="brand-sub">{environment ? `AI Robotix · ${environment}` : "AI Robotix"}</span>
				</span>
			</Link>
			<nav className="nav" aria-label="Gateway">
				{items}
			</nav>
			<div className="gateway-status" role="status">
				<div className="gateway-status-title">
					<span className={`status-dot${online ? "" : overview.isPending ? " pending" : " danger"}`} aria-hidden="true" />
					{online ? "Gateway online" : overview.isPending ? "Connecting…" : "Gateway unreachable"}
				</div>
				<div className="gateway-status-sub">Last event {ago(overview.data?.lastEventAt ?? null)}</div>
			</div>
		</>
	)
}

const GlobalSearch = () => {
	const navigate = useNavigate()
	const [term, setTerm] = useState("")
	const input = useRef<HTMLInputElement>(null)
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault()
				input.current?.focus()
			}
		}
		window.addEventListener("keydown", onKey)
		return () => window.removeEventListener("keydown", onKey)
	}, [])
	return (
		<form
			className="global-search"
			role="search"
			onSubmit={(event) => {
				event.preventDefault()
				const q = term.trim()
				void navigate({ to: "/events", search: q ? { q } : {} })
				input.current?.blur()
			}}
		>
			<Search size={16} aria-hidden="true" />
			<label className="sr-only" htmlFor="global-search">
				Search events by type or id
			</label>
			<input
				id="global-search"
				ref={input}
				type="search"
				placeholder="Search events, sources…"
				value={term}
				onChange={(e) => setTerm(e.target.value)}
			/>
			<kbd aria-hidden="true">⌘K</kbd>
		</form>
	)
}

export const Shell = () => {
	const { pathname } = useLocation()
	const [open, setOpen] = useState(false)
	const title = TITLES[pathname] ?? "Webhook Gateway"
	useEffect(() => {
		document.title = `${title} · Webhook Gateway`
	}, [title])
	return (
		<div className={`app${open ? " nav-open" : ""}`}>
			<aside className="sidebar" aria-label="Navigation">
				<button type="button" className="icon-button sidebar-close" aria-label="Close navigation" onClick={() => setOpen(false)}>
					<X size={18} aria-hidden="true" />
				</button>
				<Sidebar onNavigate={() => setOpen(false)} />
			</aside>
			{open ? <button type="button" className="scrim" aria-label="Close navigation" onClick={() => setOpen(false)} /> : null}
			<div className="main">
				<header className="topbar">
					<button type="button" className="icon-button menu-button" aria-label="Open navigation" onClick={() => setOpen(true)}>
						<Menu size={18} aria-hidden="true" />
					</button>
					<nav className="breadcrumb" aria-label="Breadcrumb">
						<Link to="/">Webhook Gateway</Link>
						<ChevronRight size={14} aria-hidden="true" />
						<span aria-current="page">{title}</span>
					</nav>
					<div className="topbar-actions">
						<GlobalSearch />
						<ThemeToggle />
						{pathname === "/connect" ? null : (
							<Link to="/connect" className="btn btn-primary connect-cta">
								<Plus size={16} aria-hidden="true" className="cta-icon" />
								<span className="cta-label">Connect project</span>
							</Link>
						)}
					</div>
				</header>
				<main className="content">
					<Outlet />
				</main>
			</div>
		</div>
	)
}
