/** Shared building blocks for the dashboard, matching the Arc kit used in the Jav Design file ("Rediseño · Arc"). */
import {
	AudioLines,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	CircleAlert,
	Copy,
	GitBranch,
	Info,
	Mail,
	Moon,
	Search,
	Sun,
	Webhook,
	X,
	type LucideIcon,
} from "lucide-react"
import { type ReactNode, useState } from "react"

// ---- formatting ------------------------------------------------------------------------------------------

export const number = new Intl.NumberFormat()
export const ago = (iso: string | null) => {
	if (!iso) return "never"
	const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
	if (seconds < 60) return `${seconds}s ago`
	if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`
	if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`
	return `${Math.round(seconds / 86_400)}d ago`
}
export const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—")
/** "owner_not_resolved_in_time" → "Owner not resolved in time". */
export const sentence = (value: string) => {
	const words = value.replaceAll("_", " ").replaceAll(".", " ")
	return words.charAt(0).toUpperCase() + words.slice(1)
}
export const label = (value: string) => value.replaceAll("_", " ")
const HTTP: Record<string, string> = {
	"400": "Bad Request",
	"401": "Unauthorized",
	"403": "Forbidden",
	"404": "Not Found",
	"408": "Request Timeout",
	"410": "Gone",
	"413": "Payload Too Large",
	"429": "Too Many Requests",
	"500": "Internal Server Error",
	"502": "Bad Gateway",
	"503": "Service Unavailable",
	"504": "Gateway Timeout",
}
/** Delivery error codes: "http_410" → "410 Gone"; anything else as a sentence. */
export const errorText = (code: string) => {
	const http = /^http_(\d{3})$/.exec(code)
	if (http) return `${http[1]}${HTTP[http[1]!] ? ` ${HTTP[http[1]!]}` : ""}`
	return sentence(code)
}
export const percent = (part: number, whole: number) => {
	if (whole === 0) return "—"
	const value = (part / whole) * 100
	if (value > 0 && value < 0.1) return "<0.1%"
	return `${value >= 99.95 || value === 0 ? Math.round(value) : value.toFixed(1)}%`
}

/** "com.resend.email.sent", "com.resend.email.delivered" → "com.resend.email.{sent, delivered}". */
export const compactTypes = (types: ReadonlyArray<string>) => {
	if (types.length === 0 || (types.length === 1 && types[0] === "*")) return "* (all event types)"
	if (types.length === 1) return types[0]!
	const parts = types.map((t) => t.split("."))
	const shared: string[] = []
	for (let i = 0; i < Math.min(...parts.map((p) => p.length)) - 1; i++) {
		const piece = parts[0]![i]!
		if (parts.every((p) => p[i] === piece)) shared.push(piece)
		else break
	}
	if (shared.length === 0) return types.join(", ")
	const rest = parts.map((p) => p.slice(shared.length).join("."))
	return `${shared.join(".")}.{${rest.join(", ")}}`
}

// ---- status badges ---------------------------------------------------------------------------------------

export type Tone = "success" | "warning" | "danger" | "neutral"

/** Every status keeps its text label; color only reinforces it. */
export const TONE: Record<string, Tone> = {
	routed: "success",
	delivered: "success",
	active: "success",
	closed: "success",
	pending: "neutral",
	processing: "neutral",
	ignored: "neutral",
	cancelled: "neutral",
	paused: "neutral",
	retrying: "warning",
	half_open: "warning",
	unresolved: "warning",
	deprecated: "warning",
	suspended: "warning",
	degraded: "warning",
	quarantined: "warning",
	dead_letter: "danger",
	needs_replay: "danger",
	open: "danger",
	disabled: "danger",
}
export const toneOf = (state: string): Tone => TONE[state] ?? "neutral"

export const Badge = ({ value, tone, children }: { value?: string; tone?: Tone; children?: ReactNode }) => {
	const t = tone ?? (value ? toneOf(value) : "neutral")
	return <span className={`badge${t === "neutral" ? "" : ` badge-${t}`}`}>{children ?? (value ? label(value) : "")}</span>
}

export const EnvBadge = ({ environment }: { environment: string | undefined }) =>
	environment ? <span className={`badge ${environment === "production" ? "badge-production" : "badge-info"}`}>{environment}</span> : null

// ---- layout pieces ---------------------------------------------------------------------------------------

export const PageHead = ({
	title,
	description,
	badge,
	aside,
}: {
	title: string
	description: ReactNode
	badge?: ReactNode
	aside?: ReactNode
}) => (
	<header className="page-head">
		<div className="page-head-text">
			<div className="page-title">
				<h1>{title}</h1>
				{badge}
			</div>
			<p>{description}</p>
		</div>
		{aside ? <div className="page-head-aside">{aside}</div> : null}
	</header>
)

/** KPI card: label with a status pill, a large value and a one-line note. */
export const MetricCard = ({
	label: name,
	value,
	note,
	pill,
	pillTone = "success",
	noteTone,
}: {
	label: string
	value: ReactNode
	note: string
	pill?: string | undefined
	pillTone?: Tone
	noteTone?: Tone
}) => (
	<div className="metric">
		<div className="metric-top">
			<span>{name}</span>
			{pill ? <span className={`pill pill-${pillTone}`}>{pill}</span> : null}
		</div>
		<div className="metric-value">{typeof value === "number" ? number.format(value) : value}</div>
		<div className={`metric-note${noteTone ? ` tone-${noteTone}` : ""}`} title={note}>
			{note}
		</div>
	</div>
)

export const EmptyState = ({
	icon: Icon,
	title,
	text,
	children,
}: {
	icon: LucideIcon
	title: string
	text?: string
	children?: ReactNode
}) => (
	<div className="empty">
		<div className="empty-icon">
			<Icon size={20} aria-hidden="true" />
		</div>
		<div className="empty-title">{title}</div>
		{text ? <p className="empty-text">{text}</p> : null}
		{children}
	</div>
)

export const Loading = ({ what }: { what: string }) => (
	<p className="loading" role="status">
		Loading {what}…
	</p>
)
export const Failed = ({ error }: { error: unknown }) => (
	<Alert tone="danger" title="Could not load data">
		{error instanceof Error ? error.message : "management API unavailable"}. Retrying automatically.
	</Alert>
)

export const Alert = ({
	tone = "info",
	title,
	children,
	onDismiss,
}: {
	tone?: "info" | "danger" | "success" | "warning"
	title: string
	children?: ReactNode
	onDismiss?: () => void
}) => (
	<div className={`alert alert-${tone}`} role={tone === "danger" ? "alert" : "status"}>
		{tone === "info" ? (
			<Info size={18} aria-hidden="true" />
		) : tone === "success" ? (
			<Check size={18} aria-hidden="true" />
		) : (
			<CircleAlert size={18} aria-hidden="true" />
		)}
		<div className="alert-body">
			<div className="alert-title">{title}</div>
			{children ? <div className="alert-text">{children}</div> : null}
		</div>
		{onDismiss ? (
			<button type="button" className="alert-close" aria-label="Dismiss" onClick={onDismiss}>
				<X size={16} aria-hidden="true" />
			</button>
		) : null}
	</div>
)

// ---- controls --------------------------------------------------------------------------------------------

/** Segmented control (period, organization). */
export const Segmented = <T extends string>({
	options,
	value,
	onChange,
	label: name,
}: {
	options: ReadonlyArray<readonly [T, string]>
	value: T
	onChange: (value: T) => void
	label: string
}) => (
	<div className="segmented" role="group" aria-label={name}>
		{options.map(([key, text]) => (
			<button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
				{text}
			</button>
		))}
	</div>
)

/** Tabs with counts ("All · 4,793"). */
export const CountTabs = <T extends string>({
	tabs,
	value,
	onChange,
}: {
	tabs: ReadonlyArray<readonly [T, string, number]>
	value: T
	onChange: (value: T) => void
}) => (
	<div className="segmented tabs" role="group" aria-label="Filter by state">
		{tabs.map(([key, text, count]) => (
			<button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
				{text} · {number.format(count)}
			</button>
		))}
	</div>
)

export const SelectField = ({
	value,
	onChange,
	options,
	label: name,
	className,
}: {
	value: string
	onChange: (value: string) => void
	options: ReadonlyArray<readonly [string, string]>
	label: string
	className?: string
}) => (
	<label className={`select-field${className ? ` ${className}` : ""}`}>
		<span className="sr-only">{name}</span>
		<select value={value} onChange={(e) => onChange(e.target.value)}>
			{options.map(([key, text]) => (
				<option key={key} value={key}>
					{text}
				</option>
			))}
		</select>
		<ChevronDown size={16} aria-hidden="true" />
	</label>
)

export const SearchField = ({
	value,
	onChange,
	placeholder,
	className,
}: {
	value: string
	onChange: (value: string) => void
	placeholder: string
	className?: string
}) => (
	<label className={`search-field${className ? ` ${className}` : ""}`}>
		<Search size={16} aria-hidden="true" />
		<span className="sr-only">{placeholder}</span>
		<input type="search" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
	</label>
)

/** "‹ 1 2 3 … 48 ›" with the current page outlined. */
export const Pagination = ({ page, pages, onChange }: { page: number; pages: number; onChange: (page: number) => void }) => {
	if (pages <= 1) return null
	const visible = new Set([1, 2, 3, page - 1, page, page + 1, pages].filter((p) => p >= 1 && p <= pages))
	const list = [...visible].toSorted((a, b) => a - b)
	return (
		<nav className="pagination" aria-label="Pagination">
			<button type="button" className="page-arrow" disabled={page <= 1} onClick={() => onChange(page - 1)} aria-label="Previous page">
				<ChevronLeft size={16} aria-hidden="true" />
			</button>
			{list.map((p, i) => (
				<span key={p} className="page-item">
					{i > 0 && p - list[i - 1]! > 1 ? <span className="page-gap">…</span> : null}
					<button type="button" className="page-number" aria-current={p === page ? "page" : undefined} onClick={() => onChange(p)}>
						{p}
					</button>
				</span>
			))}
			<button type="button" className="page-arrow" disabled={page >= pages} onClick={() => onChange(page + 1)} aria-label="Next page">
				<ChevronRight size={16} aria-hidden="true" />
			</button>
		</nav>
	)
}
export const PAGE_SIZE = 10
export const pageOf = <T,>(rows: ReadonlyArray<T>, page: number) => {
	const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
	const current = Math.min(Math.max(1, page), pages)
	const start = (current - 1) * PAGE_SIZE
	return { pages, current, start, slice: rows.slice(start, start + PAGE_SIZE) }
}

export const Avatar = ({ name }: { name: string }) => {
	const words = name.split(/[\s:._-]+/).filter(Boolean)
	const initials = (words.length > 1 && name.includes("-") ? `${words[0]![0]}${words[1]![0]}` : (words[0]?.[0] ?? "?")).toUpperCase()
	return (
		<span className="avatar" aria-hidden="true">
			{initials}
		</span>
	)
}

// ---- providers -------------------------------------------------------------------------------------------

const PROVIDER_ICON: Record<string, LucideIcon> = { resend: Mail, elevenlabs: AudioLines, github: GitBranch }
export const providerIcon = (provider: string) => PROVIDER_ICON[provider] ?? Webhook
export const ProviderIcon = ({ provider, boxed = true }: { provider: string; boxed?: boolean }) => {
	const Icon = providerIcon(provider)
	return boxed ? (
		<span className="icon-box" aria-hidden="true">
			<Icon size={16} />
		</span>
	) : (
		<Icon size={16} className="provider-glyph" aria-hidden="true" />
	)
}

// ---- copy ------------------------------------------------------------------------------------------------

export const useCopy = (text: string) => {
	const [done, setDone] = useState(false)
	const copy = () => {
		void navigator.clipboard?.writeText(text).then(() => {
			setDone(true)
			setTimeout(() => setDone(false), 1500)
		})
	}
	return { done, copy }
}

export const CopyButton = ({ text, label: name = "Copy" }: { text: string; label?: string }) => {
	const { done, copy } = useCopy(text)
	return (
		<button type="button" className="btn btn-secondary" onClick={copy}>
			{done ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
			{done ? "Copied" : name}
		</button>
	)
}

export const CopyIcon = ({ text, what }: { text: string; what: string }) => {
	const { done, copy } = useCopy(text)
	return (
		<button
			type="button"
			className={`copy-icon${done ? " done" : ""}`}
			onClick={copy}
			aria-label={`Copy ${what}`}
			title={done ? "Copied" : `Copy ${what}`}
		>
			{done ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
		</button>
	)
}

// ---- theme -----------------------------------------------------------------------------------------------

const currentTheme = () =>
	(document.documentElement.dataset.theme as "light" | "dark" | undefined) ??
	(matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")

/** Light and dark, like the design's "Modo" axis. Follows the system until the viewer picks one. */
export const ThemeToggle = () => {
	const [theme, setTheme] = useState(currentTheme)
	const next = theme === "dark" ? "light" : "dark"
	return (
		<button
			type="button"
			className="icon-button"
			aria-label={`Switch to ${next} mode`}
			title={`Switch to ${next} mode`}
			onClick={() => {
				document.documentElement.dataset.theme = next
				setTheme(next)
				try {
					localStorage.setItem("wg-theme", next)
				} catch {
					// The chosen theme still applies for this visit when storage is unavailable.
				}
			}}
		>
			{theme === "dark" ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
		</button>
	)
}
