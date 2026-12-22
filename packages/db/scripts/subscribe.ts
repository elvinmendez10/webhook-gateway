/** Attach one app to an existing provider source without creating another provider endpoint. */
import { parseArgs } from "node:util"
import { SQL } from "bun"
import { and, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Option, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import { envVarForSecretRef } from "@webhook-gateway/security"
import { createDestination, createSubscription, ensureApplication, findSourceByPublicId, grantResource, schema as t } from "../src/index.ts"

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
const { source, app, env, org, actor, url, agent, voice } = values
const bindings = Object.entries({
	agent,
	voice,
	flows_template_run: values["flow-run"],
	flows_generation: values["flow-generation"],
	reception_workspace: values["reception-workspace"],
	github_repository: values["github-repository"],
	github_organization: values["github-organization"],
	github_installation: values["github-installation"],
}).filter((entry): entry is [string, string] => entry[1] !== undefined)
const binding = bindings[0]
const host = values["approved-host"]
const secretRef = values["secret-ref"]
const eventTypes = values.types?.split(",")
const config = await Effect.runPromise(loadConfig(process.env, "migrate"))
const expected = config.environment === "test" ? "development" : config.environment
if (
	!source ||
	!app ||
	!org ||
	env !== expected ||
	!actor?.trim() ||
	!url ||
	!host ||
	!secretRef ||
	!eventTypes?.length ||
	!URL.canParse(url)
) {
	console.error(
		"Required: --org NAME --env ENV --app SLUG --source PUBLIC_ID --approved-host HOST --url HTTPS_URL --secret-ref REF --types TYPE[,TYPE] --actor OPERATOR [--agent ID | --voice ID | --flow-run ID | --flow-generation ID | --reception-workspace ID | --github-repository ID | --github-organization ID | --github-installation ID]",
	)
	process.exit(1)
}
const target = new URL(url)
if (
	target.protocol !== "https:" ||
	target.hostname !== host ||
	target.username ||
	target.password ||
	target.search ||
	target.hash ||
	(target.port && config.environment !== "test") ||
	!/^subscriptions\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+$/.test(secretRef) ||
	!secretRef.startsWith("subscriptions/" + env + "/" + app + "/")
) {
	console.error("Use an approved HTTPS host, no query or credentials, and subscriptions/<env>/<app>/<name> as the secret reference.")
	process.exit(1)
}
const client = new SQL(Redacted.value(config.databaseUrl), { max: 1, connectionTimeout: 3 })
const db = drizzle({ client })
try {
	const result = await db.transaction(async (tx) => {
		// Secret references are normalized to uppercase environment names. Serialize
		// registrations for that name across organizations and reject historical reuse.
		const variable = envVarForSecretRef(secretRef)
		await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${variable},0))`)
		const [collision] = await tx
			.select({ id: t.subscriptionVersions.id })
			.from(t.subscriptionVersions)
			.where(
				sql`'SECRET_' || trim(both '_' from regexp_replace(upper(${t.subscriptionVersions.secretRef}), '[^A-Z0-9]+', '_', 'g')) = ${variable}`,
			)
			.limit(1)
		if (collision) throw Error("subscription signing key already assigned")
		const found = await Effect.runPromise(findSourceByPublicId(tx, source))
		if (Option.isNone(found)) throw Error("unknown source")
		const src = found.value
		if (
			src.environment !== env ||
			src.status !== "active" ||
			eventTypes.some((type) => !type.startsWith("com." + src.provider + ".") || !/^[a-z0-9._-]+$/.test(type))
		)
			throw Error("invalid source or types")
		// Each binding kind belongs to one provider; GitHub ids are the numeric ids from the webhook payload.
		const bindingProvider = binding?.[0].startsWith("github_") ? "github" : "elevenlabs"
		const validId = binding && (bindingProvider === "github" ? /^[1-9][0-9]{0,19}$/ : /^[a-zA-Z0-9_-]{1,200}$/).test(binding[1])
		if (binding && (src.provider !== bindingProvider || bindings.length !== 1 || !validId)) throw Error("invalid ownership")
		const [organization] = await tx
			.select()
			.from(t.organizations)
			.where(and(eq(t.organizations.id, src.orgId), eq(t.organizations.name, org)))
			.for("update")
		if (!organization) throw Error("scope mismatch")
		const appId = await Effect.runPromise(ensureApplication(tx, { orgId: src.orgId, environment: env, slug: app }))
		const [application] = await tx.select().from(t.applications).where(eq(t.applications.id, appId)).for("update")
		if (application?.status !== "active") throw Error("inactive app")
		const [existing] = await tx
			.select()
			.from(t.destinations)
			.where(and(eq(t.destinations.appId, appId), eq(t.destinations.approvedHost, host)))
		const destinationId = existing?.id ?? (await Effect.runPromise(createDestination(tx, { appId, approvedHost: host, actor })))
		const [duplicate] = await tx
			.select({ id: t.subscriptions.id })
			.from(t.subscriptions)
			.innerJoin(t.subscriptionVersions, eq(t.subscriptionVersions.id, t.subscriptions.activeVersionId))
			.where(and(eq(t.subscriptions.appId, appId), eq(t.subscriptions.sourceId, src.id), eq(t.subscriptionVersions.url, target.href)))
		if (duplicate) throw Error("duplicate target")
		if (binding) {
			const grant = await Effect.runPromise(
				grantResource(tx, {
					accountId: src.providerAccountId,
					appId,
					resourceKind: binding[0],
					externalId: binding[1],
					actor,
				}),
			)
			if (grant.row.appId !== appId) throw Error("ownership conflict")
		}
		return Effect.runPromise(
			createSubscription(tx, {
				appId,
				sourceId: src.id,
				destinationId,
				url: target.href,
				secretRef,
				actor,
				filter: { eventTypes, where: [] },
			}),
		)
	})
	console.log(JSON.stringify({ ...result, secretVariable: envVarForSecretRef(secretRef) }))
} catch {
	console.error(
		"Subscription failed. Check the organization, source, account ownership, destination, existing subscriptions and database. No secrets were printed.",
	)
	process.exitCode = 1
} finally {
	await client.close()
}
