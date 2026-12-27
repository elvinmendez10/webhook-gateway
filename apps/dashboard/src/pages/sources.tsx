import { useQuery } from "@tanstack/react-query"
import { useNavigate, useSearch } from "@tanstack/react-router"
import { Webhook } from "lucide-react"
import { orpc, REFRESH_MS } from "../api.ts"
import {
	ago,
	Badge,
	CopyIcon,
	EmptyState,
	Failed,
	Loading,
	number,
	PageHead,
	ProviderIcon,
	SearchField,
	SelectField,
	time,
} from "../ui.tsx"

export const Sources = () => {
	const search = useSearch({ from: "/sources" })
	const navigate = useNavigate({ from: "/sources" })
	const sources = useQuery({ ...orpc.dashboard.sources.queryOptions(), refetchInterval: REFRESH_MS })
	const status = useQuery({ ...orpc.system.status.queryOptions(), refetchInterval: 30_000 })
	const base = status.data?.publicBaseUrl ?? undefined
	const providers = [...new Set((sources.data ?? []).map((s) => s.provider))].toSorted()
	const needle = (search.q ?? "").trim().toLowerCase()
	const rows = (sources.data ?? []).filter(
		(s) =>
			(!search.provider || s.provider === search.provider) &&
			(!needle || [s.publicId, s.provider, s.account, s.organization].some((v) => v.toLowerCase().includes(needle))),
	)
	const aside = (
		<>
			<SelectField
				className="w-180"
				label="Provider"
				value={search.provider ?? ""}
				options={[["", "All providers"], ...providers.map((p) => [p, p] as const)]}
				onChange={(value) => navigate({ search: { ...search, provider: value || undefined } })}
			/>
			<SearchField
				className="w-240"
				placeholder="Filter sources"
				value={search.q ?? ""}
				onChange={(value) => navigate({ search: { ...search, q: value || undefined }, replace: true })}
			/>
		</>
	)
	return (
		<div className="page">
			<PageHead
				title="Sources"
				description={
					sources.data
						? `${sources.data.length} provider source${sources.data.length === 1 ? "" : "s"} · one webhook endpoint each, shared by every subscribed project`
						: "Shared webhook endpoints for provider events"
				}
				aside={aside}
			/>
			{sources.isPending ? (
				<Loading what="sources" />
			) : sources.isError ? (
				<Failed error={sources.error} />
			) : rows.length === 0 ? (
				<EmptyState
					icon={Webhook}
					title={sources.data.length === 0 ? "No provider sources yet" : "No sources match"}
					text={
						sources.data.length === 0
							? "Create one with gw:bootstrap, then register its URL with the provider."
							: "Try another provider or filter."
					}
				/>
			) : (
				<div className="table-wrap">
					<table className="table">
						<thead>
							<tr>
								<th>Provider</th>
								<th>Ingress URL</th>
								<th>Organization</th>
								<th>State</th>
								<th className="num">Apps</th>
								<th className="num">Events 24h</th>
								<th className="num">Quarantined</th>
								<th className="num">Last event</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((s) => {
								const path = `/hooks/${s.provider}/${s.publicId}`
								return (
									<tr key={s.publicId}>
										<td>
											<div className="cell-provider">
												<ProviderIcon provider={s.provider} />
												<div className="cell-stack">
													<span className="cell-strong">{s.provider}</span>
													<span className="muted small">{s.account}</span>
												</div>
											</div>
										</td>
										<td>
											<div className="cell-copy">
												<div className="cell-stack">
													<span className="cell-mono">{s.publicId}</span>
													<span className="cell-mono muted">/hooks/{s.provider}/</span>
												</div>
												<CopyIcon text={base ? `${base}${path}` : path} what={base ? "ingress URL" : "ingress path"} />
											</div>
										</td>
										<td className="secondary">{s.organization}</td>
										<td>
											<Badge value={s.status} />
										</td>
										<td className={`num${s.subscribers === 0 ? " muted" : ""}`}>{s.subscribers}</td>
										<td className={`num strong${s.events24h === 0 ? " muted" : ""}`}>{number.format(s.events24h)}</td>
										<td className={`num${s.quarantined24h > 0 ? " tone-warning" : " muted"}`}>{number.format(s.quarantined24h)}</td>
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
