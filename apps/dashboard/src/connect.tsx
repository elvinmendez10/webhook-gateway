/**
 * "Connect project": the `gw:subscribe` command as a form. It connects an app to an existing provider source
 * (no new provider webhook). The signing secret is a reference: its value lives in the gateway's secret store.
 * "Generate" creates a value in this browser only, for you to copy into the gateway and the app.
 */
import { useMutation, useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { useMemo, useState } from "react"
import { client, orpc } from "./api.ts"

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
		return new URL(url).hostname
	} catch {
		return ""
	}
}

const Copy = ({ text }: { text: string }) => {
	const [done, setDone] = useState(false)
	return (
		<button
			type="button"
			className="link-button"
			onClick={() => {
				void navigator.clipboard?.writeText(text).then(() => setDone(true))
			}}
		>
			{done ? "Copied" : "Copy"}
		</button>
	)
}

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

	const source = sources.data?.find((s) => s.publicId === sourceId && s.environment === environment)
	const provider = source?.provider ?? ""
	const host = hostOf(url)
	const secretRef = `subscriptions/${environment}/${app || "<project>"}/${secretName}`
	const fullTypes = types.map((t) => `com.${provider}.${t}`)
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

	const cli = [
		"bun run gw:subscribe",
		`--org "${source?.organization ?? "<org>"}"`,
		`--env ${environment}`,
		`--app ${app || "<project>"}`,
		`--source ${sourceId || "<source>"}`,
		`--approved-host ${host || "<host>"}`,
		`--url ${url}`,
		`--secret-ref ${secretRef}`,
		`--types ${fullTypes.join(",") || "<types>"}`,
		...(ownershipKind && ownershipId ? [`--${OWNERSHIP_FLAG[ownershipKind]} ${ownershipId}`] : []),
		`--actor ${actor || "<you>"}`,
	].join(" \\\n  ")

	const ready = Boolean(source && app && host && types.length > 0 && actor.trim())
	const result = connect.data
	const toggle = (type: string) => setTypes(types.includes(type) ? types.filter((t) => t !== type) : [...types, type])

	return (
		<div className="grid-connect">
			<form
				className="card form"
				onSubmit={(e) => {
					e.preventDefault()
					if (!ready) return
					if (window.confirm(`Connect "${app}" to ${provider} source ${sourceId}?\n\nDeliveries will go to ${url}`)) connect.mutate()
				}}
			>
				<h2>Connect a project</h2>
				<p className="muted small">
					Subscribes a project to an existing provider webhook. No new Resend or provider webhook is created. Environment:{" "}
					<strong>{environment}</strong>.
				</p>

				<label className="field">
					<span>1. Provider source (the shared webhook)</span>
					<select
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
						{(sources.data ?? [])
							.filter((s) => s.environment === environment && s.status === "active")
							.map((s) => (
								<option key={s.publicId} value={s.publicId}>
									{s.provider} · {s.organization} · {s.account} ({s.publicId})
								</option>
							))}
					</select>
				</label>

				<label className="field">
					<span>2. Project name</span>
					<input
						value={app}
						onChange={(e) => setApp(e.target.value.toLowerCase())}
						placeholder="billing"
						list="existing-apps"
						pattern="[a-z0-9][a-z0-9-]*"
						required
					/>
					<datalist id="existing-apps">
						{existingApps.map((slug) => (
							<option key={slug} value={slug} />
						))}
					</datalist>
					<small className="muted">A new name creates the project; an existing one adds a subscription to it.</small>
				</label>

				<label className="field">
					<span>3. Where the project receives events (HTTPS)</span>
					<input
						value={url}
						onChange={(e) => setUrl(e.target.value.trim())}
						placeholder="https://billing.company.com/webhooks/gateway"
						required
					/>
					<small className="muted">
						Approved host: {host ? <span className="mono">{host}</span> : "—"} (deliveries can only go to this host)
					</small>
				</label>

				<fieldset className="field">
					<legend>4. Events it wants</legend>
					{provider ? (
						<div className="chips">
							{(CATALOG[provider] ?? []).map((type) => (
								<label key={type} className={`chip ${types.includes(type) ? "chip-on" : ""}`}>
									<input type="checkbox" checked={types.includes(type)} onChange={() => toggle(type)} />
									{type}
								</label>
							))}
							{types
								.filter((t) => !(CATALOG[provider] ?? []).includes(t))
								.map((type) => (
									<label key={type} className="chip chip-on">
										<input type="checkbox" checked onChange={() => toggle(type)} />
										{type}
									</label>
								))}
							<span className="inline">
								<input value={customType} onChange={(e) => setCustomType(e.target.value.trim())} placeholder="other type" />
								<button
									type="button"
									className="link-button"
									onClick={() => {
										if (/^[a-z0-9._-]+$/.test(customType) && !types.includes(customType)) setTypes([...types, customType])
										setCustomType("")
									}}
								>
									Add
								</button>
							</span>
						</div>
					) : (
						<p className="muted small">Choose a source first.</p>
					)}
				</fieldset>

				{OWNERSHIP[provider] ? (
					<fieldset className="field">
						<legend>5. What this project owns (optional)</legend>
						<div className="inline">
							<select value={ownershipKind} onChange={(e) => setOwnershipKind(e.target.value)}>
								<option value="">No binding now</option>
								{OWNERSHIP[provider]!.map(([kind, label]) => (
									<option key={kind} value={kind}>
										{label}
									</option>
								))}
							</select>
							{ownershipKind ? (
								<input value={ownershipId} onChange={(e) => setOwnershipId(e.target.value.trim())} placeholder="ID" />
							) : null}
						</div>
						<small className="muted">
							Events for this resource go only to this project. Resend emails are linked automatically when sent through the gateway.
						</small>
					</fieldset>
				) : null}

				<label className="field">
					<span>{OWNERSHIP[provider] ? "6" : "5"}. Signing secret name</span>
					<div className="inline">
						<span className="mono small">
							subscriptions/{environment}/{app || "<project>"}/
						</span>
						<input value={secretName} onChange={(e) => setSecretName(e.target.value.toLowerCase())} pattern="[a-z0-9-]+" required />
					</div>
					<small className="muted">
						Gateway variable <span className="mono">{envVar(secretRef)}</span>:{" "}
						{secret.data ? (
							secret.data.configured ? (
								<span className="good-text">configured ✓</span>
							) : (
								<span className="warn-text">not configured yet</span>
							)
						) : (
							"—"
						)}
					</small>
					<div>
						<button type="button" className="link-button" onClick={() => setGenerated(generateSecret())}>
							Generate a new signing secret
						</button>
					</div>
					{generated ? (
						<div className="secret-box">
							<div className="mono break">{generated}</div>
							<Copy text={generated} />
							<p className="small">
								Generated in this browser only, never sent to the gateway. Put it in the gateway as{" "}
								<span className="mono">{envVar(secretRef)}</span> (then restart the worker) and give the same value to the project.
							</p>
						</div>
					) : null}
				</label>

				<label className="field">
					<span>Your name (audit log)</span>
					<input value={actor} onChange={(e) => setActor(e.target.value)} placeholder="elvin" required />
				</label>

				<button type="submit" className="primary" disabled={!ready || connect.isPending}>
					{connect.isPending ? "Connecting…" : "Connect project"}
				</button>

				{connect.isError ? (
					<p className="error" role="alert">
						Could not connect: {connect.error instanceof Error ? connect.error.message : "management API unavailable"}.
					</p>
				) : null}
				{result?._tag === "Rejected" ? (
					<p className="error" role="alert">
						Not connected. {REASONS[result.reason] ?? result.reason}
					</p>
				) : null}
				{result?._tag === "Connected" ? (
					<div className="success" role="status">
						<strong>Connected.</strong> Subscription <span className="mono">{result.subscriptionId.slice(0, 8)}</span> is active.
						<ul>
							<li>
								Signing secret <span className="mono">{result.secretVariable}</span>:{" "}
								{"secretConfigured" in result && result.secretConfigured ? (
									"configured in the gateway ✓"
								) : (
									<strong>set it in the gateway, then restart the worker; deliveries wait until it exists.</strong>
								)}
							</li>
							<li>Give the project the same secret and install the SDK (@webhook-gateway/consumer).</li>
							<li>
								<Link to="/projects">See it under Projects →</Link>
							</li>
						</ul>
					</div>
				) : null}
			</form>

			<aside className="card">
				<h2>Equivalent command</h2>
				<p className="muted small">The form runs the same code as this CLI command.</p>
				<pre className="cli">{cli}</pre>
				<Copy text={cli} />
			</aside>
		</div>
	)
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
