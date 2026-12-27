/**
 * "Connect project": the `gw:subscribe` command as a form. It connects an app to an existing provider source
 * (no new provider webhook). The signing secret is a reference: its value lives in the gateway's secret store.
 * "Generate" creates a value in this browser only, for you to copy into the gateway and the app.
 */
import { useMutation, useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { ArrowRight, Check, ChevronDown, CircleAlert, Info, KeyRound, ListChecks, Terminal } from "lucide-react"
import { type ReactNode, useMemo, useState } from "react"
import { client, orpc } from "./api.ts"
import { Alert, CopyIcon, PageHead } from "./ui.tsx"

/** Suggested event types per provider; any other type can be added by name. */
const CATALOG: Record<string, ReadonlyArray<string>> = {
	resend: [
		"email.sent",
		"email.delivered",
		"email.delivery_delayed",
		"email.bounced",
		"email.complained",
		"email.failed",
		"email.opened",
		"email.clicked",
		"email.received",
	],
	elevenlabs: [
		"post_call_transcription",
		"post_call_audio",
		"call_initiation_failure",
		"voice_removal_notice",
		"voice_removal_notice_withdrawn",
		"voice_removed",
		"flows_generation",
		"flows_template_run",
		"reception.call.completed",
		"reception.message.created",
		"reception.quote_request.created",
	],
	github: [
		"push",
		"pull_request.opened",
		"pull_request.closed",
		"pull_request.synchronize",
		"issues.opened",
		"release.published",
		"workflow_run.completed",
	],
}
const OWNERSHIP: Record<string, ReadonlyArray<readonly [string, string]>> = {
	elevenlabs: [
		["agent", "Agent ID"],
		["voice", "Voice ID"],
		["flows_template_run", "Flows template run ID"],
		["flows_generation", "Flows generation ID"],
		["reception_workspace", "Reception workspace ID"],
	],
	github: [
		["github_repository", "Repository ID (numeric)"],
		["github_organization", "Organization ID (numeric)"],
		["github_installation", "App installation ID (numeric)"],
	],
}
const OWNERSHIP_FLAG: Record<string, string> = {
	agent: "agent",
	voice: "voice",
	flows_template_run: "flow-run",
	flows_generation: "flow-generation",
	reception_workspace: "reception-workspace",
	github_repository: "github-repository",
	github_organization: "github-organization",
	github_installation: "github-installation",
}
const REASONS: Record<string, string> = {
	invalid_url: "The destination must be an HTTPS URL without credentials, query or fragment.",
	invalid_app: "The project name must be lowercase letters, digits and dashes.",
	invalid_secret_ref: "The secret reference must be subscriptions/<environment>/<project>/<name>.",
	invalid_event_types: "Choose at least one event type of this provider.",
	invalid_actor: "Enter your name for the audit log.",
	invalid_ownership: "That ownership ID is not valid for this provider.",
	unknown_source: "That source does not exist.",
	source_unavailable: "That source is not active in this environment.",
	scope_mismatch: "The source belongs to another organization.",
	inactive_app: "That project exists but is suspended or disabled.",
	duplicate_target: "This project is already subscribed to this source at that URL.",
	secret_ref_in_use: "That secret reference is already used by another subscription. Use a new name.",
	ownership_conflict: "That resource is already owned by another project.",
}
const envVar = (ref: string) =>
	`SECRET_${ref
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")}`
const generateSecret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`
const hostOf = (url: string) => {
	try {
		const parsed = new URL(url)
		return parsed.protocol === "https:" ? parsed.hostname : ""
	} catch {
		return ""
	}
}

const Step = ({ n, done, children, labelledBy }: { n: number; done?: boolean; children: ReactNode; labelledBy?: string }) => (
	<div className="step" {...(labelledBy ? { role: "group", "aria-labelledby": labelledBy } : {})}>
		<span className={`step-n${done ? " done" : ""}`} aria-hidden="true">
			{n}
		</span>
		{children}
	</div>
)

/** The equivalent CLI command, with flags highlighted like the design's code panel. */
const Command = ({ lines }: { lines: ReadonlyArray<readonly [string, string]> }) => (
	<pre className="cmd">
		<span className="cmd-base">bun run gw:subscribe</span> <span className="cont">\</span>
		{lines.map(([flag, value], i) => (
			<span key={flag}>
				{"\n  "}
				<span className="flag">{flag}</span>
				{"\u00a0"}
				{value}
				{i < lines.length - 1 ? <span className="cont"> \</span> : null}
			</span>
		))}
	</pre>
)

export const ConnectProject = () => {
	const sources = useQuery(orpc.dashboard.sources.queryOptions())
	const projects = useQuery(orpc.dashboard.projects.queryOptions())
	const status = useQuery(orpc.system.status.queryOptions())
	const environment = status.data?.environment === "test" ? "development" : (status.data?.environment ?? "development")

	const [sourceId, setSourceId] = useState("")
	const [app, setApp] = useState("")
	const [url, setUrl] = useState("https://")
	const [types, setTypes] = useState<ReadonlyArray<string>>([])
	const [customType, setCustomType] = useState("")
	const [ownershipKind, setOwnershipKind] = useState("")
	const [ownershipId, setOwnershipId] = useState("")
	const [secretName, setSecretName] = useState("main")
	const [actor, setActor] = useState("")
	const [generated, setGenerated] = useState<string | undefined>(undefined)

	const available = (sources.data ?? []).filter((s) => s.environment === environment && s.status === "active")
	const source = available.find((s) => s.publicId === sourceId)
	const provider = source?.provider ?? ""
	const host = hostOf(url)
	const secretPrefix = `subscriptions/${environment}/${app || "<project>"}/`
	const secretRef = `${secretPrefix}${secretName}`
	const fullTypes = types.map((t) => `com.${provider}.${t}`)
	const ownershipOptions = OWNERSHIP[provider]
	const existingApps = useMemo(
		() => [
			...new Set(
				(projects.data ?? []).filter((p) => p.organization === source?.organization && p.environment === environment).map((p) => p.slug),
			),
		],
		[projects.data, source?.organization, environment],
	)
	const secret = useQuery({
		...orpc.projects.secretStatus.queryOptions({ input: { secretRef } }),
		enabled: /^[a-z0-9][a-z0-9-]*$/.test(app) && /^[a-z0-9-]+$/.test(secretName),
	})

	const connect = useMutation({
		mutationFn: () =>
			client.projects.connect({
				org: source!.organization,
				app,
				source: sourceId,
				url,
				approvedHost: host,
				secretRef,
				eventTypes: fullTypes,
				actor,
				...(ownershipKind && ownershipId ? { ownership: { kind: ownershipKind, id: ownershipId } } : {}),
			}),
		onSuccess: () => {
			void projects.refetch()
			void secret.refetch()
		},
	})

	const commandLines: ReadonlyArray<readonly [string, string]> = [
		["--org", `"${source?.organization ?? "<org>"}"`],
		["--env", environment],
		["--app", app || "<project>"],
		["--source", sourceId || "<source>"],
		["--approved-host", host || "<host>"],
		["--url", url],
		["--secret-ref", secretRef],
		["--types", fullTypes.join(",") || "<types>"],
		...(ownershipKind && ownershipId ? [[`--${OWNERSHIP_FLAG[ownershipKind]}`, ownershipId] as const] : []),
		["--actor", actor || "<you>"],
	]
	const commandText = ["bun run gw:subscribe", ...commandLines.map(([flag, value]) => `${flag} ${value}`)].join(" \\\n  ")

	const missing = [
		!source && "a source",
		!/^[a-z0-9][a-z0-9-]*$/.test(app) && "project name",
		!host && "HTTPS URL",
		types.length === 0 && "at least one event type",
		!actor.trim() && "your name",
	].filter(Boolean) as string[]
	const missingText = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : (missing[0] ?? "")
	const ready = missing.length === 0
	const result = connect.data
	const toggle = (type: string) => setTypes(types.includes(type) ? types.filter((t) => t !== type) : [...types, type])
	const addCustom = () => {
		if (/^[a-z0-9._-]+$/.test(customType) && !types.includes(customType)) setTypes([...types, customType])
		setCustomType("")
	}
	let n = 0

	return (
		<div className="page">
			<PageHead
				title="Connect a project"
				description={`Subscribe a project to an existing provider webhook in ${ownershipOptions ? "seven" : "six"} steps`}
			/>
			<div className="connect-grid">
				<form
					className="panel form-card"
					onSubmit={(e) => {
						e.preventDefault()
						if (!ready) return
						if (window.confirm(`Connect "${app}" to ${provider} source ${sourceId}?\n\nDeliveries will go to ${url}`)) connect.mutate()
					}}
				>
					<div className="steps">
						<Step n={++n} done={Boolean(source)}>
							<label className="field">
								<span className="field-label">Provider source (shared webhook)</span>
								<span className="control select">
									<select
										className={sourceId ? "" : "placeholder"}
										value={sourceId}
										onChange={(e) => {
											setSourceId(e.target.value)
											setTypes([])
											setOwnershipKind("")
											setOwnershipId("")
										}}
										required
									>
										<option value="">Choose a source…</option>
										{available.map((s) => (
											<option key={s.publicId} value={s.publicId}>
												{s.provider} · {s.organization} · {s.account} ({s.publicId})
											</option>
										))}
									</select>
									<ChevronDown size={16} aria-hidden="true" />
								</span>
							</label>
						</Step>

						<Step n={++n} done={/^[a-z0-9][a-z0-9-]*$/.test(app)}>
							<label className="field">
								<span className="field-label">Project name</span>
								<span className="control">
									<input
										value={app}
										onChange={(e) => setApp(e.target.value.toLowerCase())}
										placeholder="billing"
										list="existing-apps"
										pattern="[a-z0-9][a-z0-9-]*"
										autoComplete="off"
										required
									/>
								</span>
								<datalist id="existing-apps">
									{existingApps.map((slug) => (
										<option key={slug} value={slug} />
									))}
								</datalist>
								<span className="hint">A new name creates the project; an existing one adds a subscription to it.</span>
							</label>
						</Step>

						<Step n={++n} done={Boolean(host)}>
							<label className="field">
								<span className="field-label">Where the project receives events (HTTPS)</span>
								<span className="control mono">
									<input
										value={url}
										onChange={(e) => setUrl(e.target.value.trim())}
										placeholder="https://billing.company.com/webhooks/gateway"
										inputMode="url"
										autoComplete="off"
										required
									/>
								</span>
								<span className="hint">
									Becomes the approved host
									{host ? (
										<>
											{" "}
											(<span className="mono">{host}</span>)
										</>
									) : null}{" "}
									— deliveries can only go to this host.
								</span>
							</label>
						</Step>

						<Step n={++n} done={types.length > 0} labelledBy="events-label">
							<div className="field">
								<span id="events-label" className="field-label">
									Events it wants
								</span>
								{provider ? (
									<div className="chips">
										{[...(CATALOG[provider] ?? []), ...types.filter((t) => !(CATALOG[provider] ?? []).includes(t))].map((type) => (
											<label key={type} className={`chip${types.includes(type) ? " on" : ""}`}>
												<input type="checkbox" checked={types.includes(type)} onChange={() => toggle(type)} />
												{types.includes(type) ? <Check size={12} aria-hidden="true" /> : null}
												{type}
											</label>
										))}
										<span className="chip-add">
											<input
												value={customType}
												onChange={(e) => setCustomType(e.target.value.trim())}
												onKeyDown={(e) => {
													if (e.key === "Enter") {
														e.preventDefault()
														addCustom()
													}
												}}
												placeholder="other type"
												aria-label="Other event type"
											/>
											<button type="button" onClick={addCustom}>
												Add
											</button>
										</span>
									</div>
								) : (
									<div className="placeholder-box">
										<ListChecks size={16} aria-hidden="true" />
										Choose a source first to see its event types
									</div>
								)}
							</div>
						</Step>

						{ownershipOptions ? (
							<Step n={++n} done={Boolean(ownershipKind && ownershipId)} labelledBy="owns-label">
								<div className="field">
									<span id="owns-label" className="field-label">
										<span>
											What this project owns <span className="optional">(optional)</span>
										</span>
									</span>
									<div className="inline">
										<span className="control select">
											<select
												className={ownershipKind ? "" : "placeholder"}
												value={ownershipKind}
												onChange={(e) => setOwnershipKind(e.target.value)}
												aria-label="Resource kind"
											>
												<option value="">No binding now</option>
												{ownershipOptions.map(([kind, name]) => (
													<option key={kind} value={kind}>
														{name}
													</option>
												))}
											</select>
											<ChevronDown size={16} aria-hidden="true" />
										</span>
										{ownershipKind ? (
											<span className="control mono">
												<input
													value={ownershipId}
													onChange={(e) => setOwnershipId(e.target.value.trim())}
													placeholder="ID"
													aria-label="Resource ID"
												/>
											</span>
										) : null}
									</div>
									<span className="hint">Events for this resource go only to this project. Without a binding they wait in quarantine.</span>
								</div>
							</Step>
						) : null}

						<Step n={++n} done={/^[a-z0-9-]+$/.test(secretName)}>
							<div className="field">
								<div className="field-label">
									<label htmlFor="secret-name">Signing secret name</label>
									<button type="button" className="link" onClick={() => setGenerated(generateSecret())}>
										<KeyRound size={14} aria-hidden="true" /> Generate a new signing secret
									</button>
								</div>
								<div className="joined">
									<span className="joined-prefix" title={secretPrefix}>
										{secretPrefix}
									</span>
									<input
										id="secret-name"
										value={secretName}
										onChange={(e) => setSecretName(e.target.value.toLowerCase())}
										pattern="[a-z0-9-]+"
										autoComplete="off"
										required
									/>
								</div>
								<span className="hint mono">
									Gateway variable {envVar(secretRef)}:{" "}
									{secret.data ? (
										secret.data.configured ? (
											<span style={{ color: "var(--success)" }}>configured ✓</span>
										) : (
											<span style={{ color: "var(--warning)" }}>not configured yet</span>
										)
									) : (
										"—"
									)}
								</span>
								{generated ? (
									<div className="secret-box">
										<div className="secret-value">
											<code>{generated}</code>
											<CopyIcon text={generated} what="signing secret" />
										</div>
										<span>
											Generated in this browser only, never sent to the gateway. Put it in the gateway as{" "}
											<span className="mono">{envVar(secretRef)}</span>, restart the worker, and give the same value to the project.
										</span>
									</div>
								) : null}
							</div>
						</Step>

						<Step n={++n} done={Boolean(actor.trim())}>
							<label className="field">
								<span className="field-label">Your name (audit log)</span>
								<span className="control">
									<input value={actor} onChange={(e) => setActor(e.target.value)} placeholder="elvin" autoComplete="name" required />
								</span>
								<span className="hint">Recorded as the actor of this change in the Audit log.</span>
							</label>
						</Step>
					</div>

					<div className="form-foot">
						<div className="msg" aria-live="polite">
							<Info size={16} aria-hidden="true" />
							{ready ? `Ready to connect ${app} to ${provider}.` : `Choose ${missingText} to continue.`}
						</div>
						<button type="submit" className="btn btn-primary" disabled={!ready || connect.isPending}>
							{connect.isPending ? "Connecting…" : "Connect project"}
						</button>
					</div>

					{connect.isError || result ? (
						<div className="form-result">
							{connect.isError ? (
								<div className="alert" role="alert">
									<CircleAlert size={16} aria-hidden="true" />
									<span>Could not connect: {connect.error instanceof Error ? connect.error.message : "management API unavailable"}.</span>
								</div>
							) : null}
							{result?._tag === "Rejected" ? (
								<div className="alert" role="alert">
									<CircleAlert size={16} aria-hidden="true" />
									<span>Not connected. {REASONS[result.reason] ?? result.reason}</span>
								</div>
							) : null}
							{result?._tag === "Connected" ? (
								<div className="alert success" role="status">
									<Check size={16} aria-hidden="true" />
									<div>
										<strong>Connected.</strong> Subscription <span className="mono">{result.subscriptionId.slice(0, 8)}</span> is active.
										<ul>
											<li>
												Signing secret <span className="mono">{result.secretVariable}</span>:{" "}
												{"secretConfigured" in result && result.secretConfigured
													? "configured in the gateway ✓"
													: "set it in the gateway, then restart the worker; deliveries wait until it exists."}
											</li>
											<li>Give the project the same secret and install the SDK (@webhook-gateway/consumer).</li>
										</ul>
										<Link to="/projects" className="link" style={{ marginTop: 8 }}>
											See it under Projects <ArrowRight size={14} aria-hidden="true" />
										</Link>
									</div>
								</div>
							) : null}
						</div>
					) : null}
				</form>

				<aside className="connect-side">
					<section className="panel code-card" aria-label="Equivalent command">
						<div className="code-head">
							<Terminal size={16} aria-hidden="true" />
							<span className="code-title">Equivalent command</span>
							<span className="code-lang">· shell</span>
							<CopyIcon text={commandText} what="command" />
						</div>
						<Command lines={commandLines} />
					</section>
					<Alert tone="info" title="No new webhook is created">
						The project subscribes to an existing provider source. The form runs the same code as this CLI command.
					</Alert>
				</aside>
			</div>
		</div>
	)
}
