import { useQuery } from "@tanstack/react-query"
import { useNavigate, useSearch } from "@tanstack/react-router"
import { Activity } from "lucide-react"
import { orpc, REFRESH_MS } from "../api.ts"
import {
	ago,
	Badge,
	CountTabs,
	EmptyState,
	Failed,
	Loading,
	number,
	PageHead,
	pageOf,
	Pagination,
	ProviderIcon,
	SearchField,
	SelectField,
	sentence,
	time,
} from "../ui.tsx"

const PROVIDERS = ["resend", "elevenlabs", "github"]
const STATES = ["routed", "quarantined", "unresolved", "pending", "ignored"]

export const Events = () => {
	const search = useSearch({ from: "/events" })
	const navigate = useNavigate({ from: "/events" })
	const events = useQuery({
		...orpc.dashboard.events.queryOptions({ input: search.provider ? { provider: search.provider } : {} }),
		refetchInterval: REFRESH_MS,
	})
	const all = events.data ?? []
	const counts: Record<string, number> = {}
	for (const e of all) counts[e.state] = (counts[e.state] ?? 0) + 1
	const current = search.state ?? ""
	const tabs: Array<readonly [string, string, number]> = [["", "All", all.length]]
	for (const state of STATES)
		if ((counts[state] ?? 0) > 0 || state === current || state === "routed" || state === "quarantined")
			tabs.push([state, sentence(state), counts[state] ?? 0])
	const needle = (search.q ?? "").trim().toLowerCase()
	const rows = all.filter(
		(e) => (!current || e.state === current) && (!needle || e.id.includes(needle) || (e.type ?? "").toLowerCase().includes(needle)),
	)
	const { pages, current: page, start, slice } = pageOf(rows, search.page ?? 1)
	const set = (next: Partial<typeof search>) => navigate({ search: { ...search, page: undefined, ...next } })
	return (
		<div className="page">
			<PageHead title="Events" description="Recent webhooks received from provider sources and how they were routed" />
			<div className="toolbar">
				<CountTabs tabs={tabs} value={current} onChange={(state) => set({ state: state || undefined })} />
				<span className="toolbar-gap" />
				<SelectField
					className="w-180"
					label="Provider"
					value={search.provider ?? ""}
					options={[["", "All providers"], ...PROVIDERS.map((p) => [p, p] as const)]}
					onChange={(value) => set({ provider: value || undefined })}
				/>
				<SearchField
					className="w-260"
					placeholder="Search event type or id"
					value={search.q ?? ""}
					onChange={(value) => set({ q: value || undefined })}
				/>
			</div>
			{events.isPending ? (
				<Loading what="events" />
			) : events.isError ? (
				<Failed error={events.error} />
			) : rows.length === 0 ? (
				<EmptyState icon={Activity} title="No events match" text="Events appear here as providers send webhooks to a source." />
			) : (
				<>
					<div className="table-wrap">
						<table className="table">
							<thead>
								<tr>
									<th>Received</th>
									<th>Provider</th>
									<th>Event type</th>
									<th>Routing</th>
									<th>Reason</th>
									<th className="num">Delivered</th>
								</tr>
							</thead>
							<tbody>
								{slice.map((e) => {
									const pending = e.deliveries - e.delivered
									const reason = e.reason
										? sentence(e.reason)
										: pending > 0
											? `${pending} delivery${pending === 1 ? "" : "s"} not delivered yet`
											: undefined
									return (
										<tr key={e.id}>
											<td className="secondary nowrap" title={time(e.receivedAt)}>
												{ago(e.receivedAt)}
											</td>
											<td>
												<span className="cell-provider plain">
													<ProviderIcon provider={e.provider} boxed={false} />
													<span className="cell-strong">{e.provider}</span>
												</span>
											</td>
											<td className={`cell-mono${e.type ? "" : " muted"}`} title={`event ${e.id}`}>
												{e.type ?? "— (no type)"}
											</td>
											<td>
												<Badge value={e.state} />
											</td>
											<td className={reason ? "secondary" : "muted"}>{reason ?? "—"}</td>
											<td className={`num mono${e.deliveries === 0 ? " muted" : pending > 0 ? " tone-warning" : ""}`}>
												{e.deliveries === 0 ? "—" : `${e.delivered}/${e.deliveries}`}
											</td>
										</tr>
									)
								})}
							</tbody>
						</table>
					</div>
					<div className="table-foot">
						<span>
							Showing {number.format(start + 1)}–{number.format(start + slice.length)} of {number.format(rows.length)} recent events
						</span>
						<Pagination page={page} pages={pages} onChange={(p) => navigate({ search: { ...search, page: p === 1 ? undefined : p } })} />
					</div>
				</>
			)}
		</div>
	)
}
