import { useQuery } from "@tanstack/react-query"
import { useNavigate, useSearch } from "@tanstack/react-router"
import { Download, ScrollText } from "lucide-react"
import { type AuditRow, orpc, REFRESH_MS } from "../api.ts"
import { ago, Avatar, EmptyState, Failed, Loading, number, PageHead, SearchField, SelectField, time } from "../ui.tsx"

const targetOf = (target: string) => {
	const at = target.indexOf(":")
	return at > 0 ? { kind: target.slice(0, at + 1), id: target.slice(at + 1) } : { kind: "", id: target }
}
const actionTone = (action: string) =>
	/dead_letter|revoke|delete/.test(action) ? " tone-danger" : /circuit|pause|disable/.test(action) ? " tone-warning" : ""

/** CSV of the rows currently shown (metadata only: time, actor, action, target). */
const cell = (value: string) => `"${value.replaceAll('"', '""')}"`
const downloadCsv = (rows: ReadonlyArray<AuditRow>) => {
	const csv = ["at,actor,action,target", ...rows.map((r) => [r.at, r.actor, r.action, r.target].map(cell).join(","))].join("\n")
	const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }))
	const link = Object.assign(document.createElement("a"), { href: url, download: `audit-log-${new Date().toISOString().slice(0, 10)}.csv` })
	link.click()
	setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const Audit = () => {
	const search = useSearch({ from: "/audit" })
	const navigate = useNavigate({ from: "/audit" })
	const audit = useQuery({ ...orpc.dashboard.audit.queryOptions(), refetchInterval: REFRESH_MS })
	const all = audit.data ?? []
	const actions = [...new Set(all.map((a) => a.action))].toSorted()
	const actors = [...new Set(all.map((a) => a.actor))].toSorted()
	const needle = (search.q ?? "").trim().toLowerCase()
	const rows = all.filter(
		(a) =>
			(!search.action || a.action === search.action) &&
			(!search.actor || a.actor === search.actor) &&
			(!needle || [a.actor, a.action, a.target].some((v) => v.toLowerCase().includes(needle))),
	)
	const set = (next: Partial<typeof search>) => navigate({ search: { ...search, ...next }, replace: true })
	return (
		<div className="page">
			<PageHead
				title="Audit log"
				description="Every change to sources, subscriptions, destinations and credentials"
				aside={
					<button type="button" className="btn btn-secondary" disabled={rows.length === 0} onClick={() => downloadCsv(rows)}>
						<Download size={16} aria-hidden="true" /> Export CSV
					</button>
				}
			/>
			<div className="toolbar">
				<SearchField
					className="w-320"
					placeholder="Search actor, action or target"
					value={search.q ?? ""}
					onChange={(value) => set({ q: value || undefined })}
				/>
				<SelectField
					className="w-180"
					label="Action"
					value={search.action ?? ""}
					options={[["", "All actions"], ...actions.map((a) => [a, a] as const)]}
					onChange={(value) => set({ action: value || undefined })}
				/>
				<SelectField
					className="w-180"
					label="Actor"
					value={search.actor ?? ""}
					options={[["", "All actors"], ...actors.map((a) => [a, a] as const)]}
					onChange={(value) => set({ actor: value || undefined })}
				/>
				<span className="toolbar-gap" />
				<span className="muted">
					{rows.length === all.length
						? `Latest ${number.format(all.length)} entries`
						: `${number.format(rows.length)} of ${number.format(all.length)} entries`}
				</span>
			</div>
			{audit.isPending ? (
				<Loading what="audit log" />
			) : audit.isError ? (
				<Failed error={audit.error} />
			) : rows.length === 0 ? (
				<EmptyState icon={ScrollText} title={all.length === 0 ? "No audited actions yet" : "No entries match"} />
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
								const target = targetOf(a.target)
								return (
									<tr key={`${a.at}-${i}`}>
										<td className="secondary nowrap" title={time(a.at)}>
											{ago(a.at)}
										</td>
										<td>
											<span className="cell-actor">
												<Avatar name={a.actor} />
												<span className="cell-strong">{a.actor}</span>
											</span>
										</td>
										<td>
											<span className={`action-chip${actionTone(a.action)}`}>{a.action}</span>
										</td>
										<td className="cell-mono wrap">
											<span className="muted">{target.kind}</span>
											<span className="secondary">{target.id}</span>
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
