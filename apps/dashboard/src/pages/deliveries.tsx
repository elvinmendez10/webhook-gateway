import { useQuery } from "@tanstack/react-query"
import { useNavigate, useSearch } from "@tanstack/react-router"
import { ChevronDown, ChevronRight, RotateCcw, Send } from "lucide-react"
import { Fragment, useState } from "react"
import { type DeliveryRow, orpc, REFRESH_MS } from "../api.ts"
import {
	ago,
	Alert,
	Badge,
	CopyButton,
	CountTabs,
	errorText,
	EmptyState,
	Failed,
	Loading,
	number,
	PageHead,
	pageOf,
	Pagination,
	SearchField,
	SelectField,
	sentence,
	time,
	useCopy,
} from "../ui.tsx"

const STATES = ["retrying", "dead_letter", "pending", "processing", "delivered", "cancelled"]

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
					<span className="muted">
						{time(a.startedAt)} · {a.httpStatus ? `HTTP ${a.httpStatus}` : (a.errorCode ?? "in flight")}
						{a.elapsedMs !== null ? ` · ${a.elapsedMs} ms` : ""}
					</span>
				</li>
			))}
		</ol>
	)
}

const lastErrorText = (d: DeliveryRow) => {
	if (d.state === "retrying" && d.dueAt) {
		const seconds = Math.round((new Date(d.dueAt).getTime() - Date.now()) / 1000)
		const error = d.lastError ? errorText(d.lastError) : "Failed"
		return seconds > 0 ? `${error} · retry in ${seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)}m`}` : `${error} · retrying`
	}
	if (d.lastError) return errorText(d.lastError)
	return d.state === "dead_letter" ? "Retry budget exhausted" : "—"
}

/** Replay stays an audited operator command (it needs the delivery body); the button copies it. */
const replayCommand = (id: string, environment: string | undefined) =>
	environment === "production"
		? `infra/vercel/prod-ops.sh bun --no-env-file packages/db/scripts/replay.ts --delivery ${id} --reason "endpoint fixed" --actor <you>`
		: `bun run gw:replay --delivery ${id} --reason "endpoint fixed" --actor <you>`

const ReplayButton = ({ command, onCopied }: { command: string; onCopied: () => void }) => {
	const { done, copy } = useCopy(command)
	return (
		<button
			type="button"
			className="btn btn-secondary btn-sm"
			title="Copy the replay command"
			onClick={(event) => {
				event.stopPropagation()
				copy()
				onCopied()
			}}
		>
			<RotateCcw size={14} aria-hidden="true" />
			{done ? "Copied" : "Replay"}
		</button>
	)
}

export const Deliveries = () => {
	const search = useSearch({ from: "/deliveries" })
	const navigate = useNavigate({ from: "/deliveries" })
	const [open, setOpen] = useState<string | undefined>(undefined)
	const [dismissed, setDismissed] = useState(false)
	const [replay, setReplay] = useState<string | undefined>(undefined)
	const status = useQuery({ ...orpc.system.status.queryOptions(), refetchInterval: 30_000 })
	const deliveries = useQuery({ ...orpc.dashboard.deliveries.queryOptions({ input: {} }), refetchInterval: REFRESH_MS })
	const all = deliveries.data ?? []
	const apps = [...new Set(all.map((d) => d.app))].toSorted()
	const scoped = all.filter((d) => !search.app || d.app === search.app)
	const counts: Record<string, number> = {}
	for (const d of scoped) counts[d.state] = (counts[d.state] ?? 0) + 1
	const current = search.state ?? ""
	const tabs: Array<readonly [string, string, number]> = [["", "All", scoped.length]]
	for (const state of STATES) if ((counts[state] ?? 0) > 0 || state === current) tabs.push([state, sentence(state), counts[state] ?? 0])
	const needle = (search.q ?? "").trim().toLowerCase()
	const rows = scoped.filter(
		(d) =>
			(!current || d.state === current) &&
			(!needle || [d.id, d.eventType ?? "", d.host, d.app].some((v) => v.toLowerCase().includes(needle))),
	)
	const { pages, current: page, start, slice } = pageOf(rows, search.page ?? 1)
	const set = (next: Partial<typeof search>) => navigate({ search: { ...search, page: undefined, ...next } })

	const dead = all.filter((d) => d.state === "dead_letter")
	const deadHosts = [...new Set(dead.map((d) => d.host))]
	const deadError = dead.find((d) => d.lastError)?.lastError
	return (
		<div className="page">
			<PageHead title="Deliveries" description="Recent attempts to deliver events to project destinations" />
			{dead.length > 0 && !dismissed ? (
				<Alert
					tone="danger"
					title={`${dead.length} deliver${dead.length === 1 ? "y" : "ies"} to ${deadHosts.length === 1 ? deadHosts[0] : `${deadHosts.length} destinations`} ${dead.length === 1 ? "is" : "are"} in dead letter`}
					onDismiss={() => setDismissed(true)}
				>
					{deadError ? `The destination last returned ${errorText(deadError)}. ` : "The retry budget is exhausted. "}
					Fix the endpoint, then replay each delivery.
				</Alert>
			) : null}
			{replay ? (
				<Alert tone="info" title="Replay command copied" onDismiss={() => setReplay(undefined)}>
					<p>Run it from the repository root (replays are audited operator actions). Replace &lt;you&gt; with your name.</p>
					<div className="command-line">
						<code>{replay}</code>
						<CopyButton text={replay} />
					</div>
				</Alert>
			) : null}
			<div className="toolbar">
				<CountTabs tabs={tabs} value={current} onChange={(state) => set({ state: state || undefined })} />
				<span className="toolbar-gap" />
				<SelectField
					className="w-180"
					label="Project"
					value={search.app ?? ""}
					options={[["", "All projects"], ...apps.map((a) => [a, a] as const)]}
					onChange={(value) => set({ app: value || undefined })}
				/>
				<SearchField
					className="w-260"
					placeholder="Search event or destination"
					value={search.q ?? ""}
					onChange={(value) => set({ q: value || undefined })}
				/>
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
				<>
					<div className="table-wrap">
						<table className="table">
							<thead>
								<tr>
									<th>Created</th>
									<th>Project · destination</th>
									<th>Event type</th>
									<th>State</th>
									<th className="num">Attempts</th>
									<th className="pad-left">Last error</th>
									<th>
										<span className="sr-only">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{slice.map((d) => {
									const expanded = open === d.id
									const tone = d.state === "dead_letter" ? " tone-danger" : d.state === "retrying" ? " tone-warning" : ""
									return (
										<Fragment key={d.id}>
											<tr className="clickable" onClick={() => setOpen(expanded ? undefined : d.id)}>
												<td className="secondary nowrap" title={time(d.createdAt)}>
													{ago(d.createdAt)}
												</td>
												<td>
													<div className="cell-stack">
														<span className="cell-strong">{d.app}</span>
														<span className="muted small">{d.host}</span>
													</div>
												</td>
												<td className="cell-mono">{d.eventType ?? "—"}</td>
												<td>
													<Badge value={d.state} />
												</td>
												<td className={`num mono${tone}`}>
													{d.attempts}
													{d.cycle > 1 ? <span className="muted"> · c{d.cycle}</span> : null}
												</td>
												<td className={`pad-left${d.state === "dead_letter" ? " tone-danger" : d.lastError ? " secondary" : " muted"}`}>
													{lastErrorText(d)}
												</td>
												<td className="actions">
													{d.state === "dead_letter" || d.state === "cancelled" ? (
														<ReplayButton
															command={replayCommand(d.id, status.data?.environment)}
															onCopied={() => setReplay(replayCommand(d.id, status.data?.environment))}
														/>
													) : (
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
													)}
												</td>
											</tr>
											{expanded ? (
												<tr className="expanded">
													<td colSpan={7}>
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
					<div className="table-foot">
						<span>
							Showing {number.format(start + 1)}–{number.format(start + slice.length)} of {number.format(rows.length)} recent deliveries
						</span>
						<Pagination page={page} pages={pages} onChange={(p) => navigate({ search: { ...search, page: p === 1 ? undefined : p } })} />
					</div>
				</>
			)}
		</div>
	)
}
