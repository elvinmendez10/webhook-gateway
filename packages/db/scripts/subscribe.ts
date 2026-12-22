/**
 * Attach one app to an existing provider source without creating another provider endpoint.
 * Same implementation as the dashboard's "Connect project" form (packages/db/src/connect.ts).
 */
import { parseArgs } from "node:util"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import type { Environment } from "@webhook-gateway/contracts"
import { connectProject } from "../src/index.ts"

const { values } = parseArgs({
	options: {
		source: { type: "string" },
		app: { type: "string" },
		env: { type: "string" },
		org: { type: "string" },
		actor: { type: "string" },
		url: { type: "string" },
		"approved-host": { type: "string" },
		"secret-ref": { type: "string" },
		types: { type: "string" },
		agent: { type: "string" },
		voice: { type: "string" },
		"flow-run": { type: "string" },
		"flow-generation": { type: "string" },
		"reception-workspace": { type: "string" },
		"github-repository": { type: "string" },
		"github-organization": { type: "string" },
		"github-installation": { type: "string" },
	},
})
const bindings = Object.entries({
	agent: values.agent,
	voice: values.voice,
	flows_template_run: values["flow-run"],
	flows_generation: values["flow-generation"],
	reception_workspace: values["reception-workspace"],
	github_repository: values["github-repository"],
	github_organization: values["github-organization"],
	github_installation: values["github-installation"],
}).filter((entry): entry is [string, string] => entry[1] !== undefined)

const config = await Effect.runPromise(loadConfig(process.env, "migrate"))
const expected = config.environment === "test" ? "development" : config.environment
const { source, app, env, org, actor, url, types } = values
const host = values["approved-host"]
const secretRef = values["secret-ref"]
if (!source || !app || !org || env !== expected || !actor?.trim() || !url || !host || !secretRef || !types || bindings.length > 1) {
	console.error(
		"Required: --org NAME --env ENV --app SLUG --source PUBLIC_ID --approved-host HOST --url HTTPS_URL --secret-ref REF --types TYPE[,TYPE] --actor OPERATOR [--agent ID | --voice ID | --flow-run ID | --flow-generation ID | --reception-workspace ID | --github-repository ID | --github-organization ID | --github-installation ID]",
	)
	process.exit(1)
}

const client = new SQL(Redacted.value(config.databaseUrl), { max: 1, connectionTimeout: 3 })
try {
	const result = await Effect.runPromise(
		connectProject(
			drizzle({ client }),
			{
				org,
				environment: env as Environment,
				app,
				sourcePublicId: source,
				url,
				approvedHost: host,
				secretRef,
				eventTypes: types.split(","),
				actor,
				...(bindings[0] ? { ownership: { kind: bindings[0][0], id: bindings[0][1] } } : {}),
			},
			{ allowPorts: config.environment === "test" },
		),
	)
	if (result._tag === "Rejected") {
		console.error(JSON.stringify({ error: "subscription_rejected", reason: result.reason }))
		process.exitCode = 1
	} else {
		console.log(
			JSON.stringify({ subscriptionId: result.subscriptionId, versionId: result.versionId, secretVariable: result.secretVariable }),
		)
	}
} catch {
	console.error("Subscription failed: the database is unavailable. No secrets were printed.")
	process.exitCode = 1
} finally {
	await client.close()
}
