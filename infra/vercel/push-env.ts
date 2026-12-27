/**
 * Sets the production environment variables of the linked Vercel project from the provisioning state file and a
 * few non-secret settings. Secret values go over stdin to `vercel env add --sensitive`, never as arguments or output.
 *
 *   bun infra/vercel/push-env.ts --scope ai-robotix --project webhook-gateway \
 *     --public-base-url https://<domain> [--state .local/vercel-production.env] [--app gateway|dashboard]
 *
 * The state file must also hold REDIS_URL (Upstash rediss://) and any SECRET_* source or subscription secrets.
 * DATABASE_URL is the API role; the worker daemon swaps in WORKER_DATABASE_URL (see vercel.json `command`).
 * `--app dashboard` sets the hosted dashboard instead: only the gateway_dashboard role and its own management token,
 * none of the gateway's payload, correlation, provider or subscription secrets.
 */
const args = new Map<string, string>()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "")
const need = (key: string) => args.get(key) || (console.error(`missing --${key}`), process.exit(1))
const scope = need("scope")
const project = need("project")
const publicBaseUrl = need("public-base-url")
const statePath = args.get("state") ?? ".local/vercel-production.env"
const app = args.get("app") ?? "gateway"
if (app !== "gateway" && app !== "dashboard") {
	console.error("--app must be gateway or dashboard")
	process.exit(1)
}

const state = new Map(
	(await Bun.file(statePath).text())
		.split("\n")
		.filter((line) => line.includes("=") && !line.startsWith("#"))
		.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
)
const fromState = (key: string) => state.get(key) || (console.error(`${statePath} has no ${key}`), process.exit(1))

const caPem = (await Bun.file(new URL("./supabase-ca.crt", import.meta.url)).text()).trim()

const common: Record<string, string> = {
	NODE_ENV: "production",
	PUBLIC_BASE_URL: publicBaseUrl,
	QUEUE_PREFIX: "gateway-prod",
	DATABASE_CA_CERT: caPem,
	DATABASE_POOL_MAX: "2",
}
const plain: Record<string, string> =
	app === "dashboard"
		? common
		: {
				...common,
				PAYLOAD_STORE: "postgres",
				// Upstash Free: offers wake the worker immediately; these only bound idle cost (docs/runbooks/self-hosting.md).
				QUEUE_POLL_MS: "120000",
				QUEUE_LOCK_REFRESH_MS: "60000",
				QUEUE_LOCK_EXPIRATION_MS: "180000",
			}
const secret: Record<string, string> =
	app === "dashboard"
		? {
				DATABASE_URL: fromState("DASHBOARD_DATABASE_URL"),
				SECRET_MANAGEMENT_API_TOKEN: fromState("DASHBOARD_MANAGEMENT_API_TOKEN"),
			}
		: {
				DATABASE_URL: fromState("API_DATABASE_URL"),
				WORKER_DATABASE_URL: fromState("WORKER_DATABASE_URL"),
				REDIS_URL: fromState("REDIS_URL"),
				...Object.fromEntries([...state].filter(([key, value]) => key.startsWith("SECRET_") && value)),
			}

const add = async (name: string, value: string, sensitive: boolean) => {
	const proc = Bun.spawn(
		[
			"vercel",
			"env",
			"add",
			name,
			"--environment",
			"production",
			"--force",
			"--yes",
			sensitive ? "--sensitive" : "--no-sensitive",
			"--scope",
			scope,
			"--project",
			project,
		],
		{ stdin: new TextEncoder().encode(value), stdout: "ignore", stderr: "pipe" },
	)
	const code = await proc.exited
	if (code !== 0) {
		// The CLI never echoes values; still, print only the first line of its error.
		const error = (await new Response(proc.stderr).text()).split("\n").find((line) => line.trim()) ?? "unknown error"
		console.error(`${name}: failed (${error.slice(0, 160)})`)
		process.exit(1)
	}
	process.stdout.write(`${name}: set${sensitive ? " (sensitive)" : ""}\n`)
}

// One CLI call at a time: parallel `vercel env add` calls race on the project and fail.
/* oxlint-disable no-await-in-loop */
for (const [name, value] of Object.entries(plain)) await add(name, value, false)
for (const [name, value] of Object.entries(secret)) await add(name, value, true)
/* oxlint-enable no-await-in-loop */
