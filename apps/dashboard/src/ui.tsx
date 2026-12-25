/** Shared building blocks for the dashboard, matching the Arc kit used in the Jav Design file. */
import { AudioLines, Check, Copy, Github, Mail, Moon, Sun, Webhook, type LucideIcon } from "lucide-react"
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
	retrying: "warning",
	half_open: "warning",
	unresolved: "warning",
	deprecated: "warning",
	suspended: "warning",
	quarantined: "danger",
	dead_letter: "danger",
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

const DOT: Record<Tone, string> = { success: "", warning: " warning", danger: " danger", neutral: " neutral" }
export const Dot = ({ tone }: { tone: Tone }) => <span className={`dot small${DOT[tone]}`} aria-hidden="true" />

// ---- layout pieces ---------------------------------------------------------------------------------------

export const PageHead = ({
	title,
	description,
	badge,
	aside,
}: {
	title: string
	description: string
	badge?: ReactNode
	aside?: ReactNode
}) => (
	<header className="page-head">
		<div>
			<div className="page-title">
				<h1>{title}</h1>
				{badge}
			</div>
			<p>{description}</p>
		</div>
		{aside}
	</header>
)

export const Metric = ({
	label: name,
	value,
	note,
	tone,
	flag,
}: {
	label: string
	value: number
	note: string
	tone?: "danger" | "warning"
	flag?: string
}) => (
	<div className="metric">
		<div className="metric-top">
			<span>{name}</span>
			{flag ? <Badge tone={tone === "danger" ? "danger" : "warning"}>{flag}</Badge> : null}
		</div>
		<div className={`metric-value${tone ? ` ${tone}` : ""}`}>{number.format(value)}</div>
		<div className="metric-note" title={note}>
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

export const Note = ({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) => (
	<div className="note">
		<Icon size={16} aria-hidden="true" />
		<span>{children}</span>
	</div>
)

export const Loading = ({ what }: { what: string }) => (
	<p className="loading" role="status">
		Loading {what}…
	</p>
)
export const Failed = ({ error }: { error: unknown }) => (
	<div className="alert" role="alert">
		Could not load data: {error instanceof Error ? error.message : "management API unavailable"}. Retrying automatically.
	</div>
)

/** Pill filters: "All" plus one tab per state, each with its count and a colored dot. */
export const StateTabs = ({
	states,
	counts,
	total,
	current,
	onChange,
}: {
	states: ReadonlyArray<string>
	counts: Record<string, number>
	total: number
	current: string
	onChange: (state: string) => void
}) => (
	<div className="tabs" role="group" aria-label="Filter by state">
		<button type="button" className="tab" aria-pressed={current === ""} onClick={() => onChange("")}>
			All <span className="count">{total}</span>
		</button>
		{states.map((state) => (
			<button key={state} type="button" className="tab" aria-pressed={current === state} onClick={() => onChange(state)}>
				<Dot tone={toneOf(state)} />
				{sentence(state)} <span className="count">{counts[state] ?? 0}</span>
			</button>
		))}
	</div>
)

// ---- providers -------------------------------------------------------------------------------------------

const PROVIDER_ICON: Record<string, LucideIcon> = { resend: Mail, elevenlabs: AudioLines, github: Github }
export const ProviderIcon = ({ provider, small }: { provider: string; small?: boolean }) => {
	const Icon = PROVIDER_ICON[provider] ?? Webhook
	return (
		<span className={`provider-icon${small ? " small" : ""}`} aria-hidden="true">
			<Icon size={small ? 14 : 16} />
		</span>
	)
}

// ---- copy ------------------------------------------------------------------------------------------------

const useCopy = (text: string) => {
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
