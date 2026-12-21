/**
 * WG-008 bootstrap CLI: creates (or reuses) an organization, application and provider account, then a new
 * source, and prints its ingress URL plus where to put the provider's signing secret. Never echoes secrets.
 *
 *   bun run gw:bootstrap --org "AI Robotix" --env development --app agt-engine \
 *     --provider resend --account resend-dev --secret-ref resend/dev/webhook [--actor you@company]
 */
import { parseArgs } from "node:util"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Cause, Effect, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import { envVarForSecretRef } from "@webhook-gateway/security"
import { setAccountApiKeyRef } from "../src/apps.ts"
import { createSource, ensureApplication, ensureOrganization, ensureProviderAccount } from "../src/sources.ts"

const { values } = parseArgs({
	options: {
		org: { type: "string" },
		env: { type: "string" },
		app: { type: "string" },
		provider: { type: "string" },
		account: { type: "string" },
		"secret-ref": { type: "string" },
		"api-key-ref": { type: "string" },
		actor: { type: "string", default: process.env.USER ?? "cli" },
	},
})

const required = ["org", "env", "app", "provider", "account", "secret-ref"] as const
const missing = required.filter((key) => !values[key])
if (missing.length > 0 || !["development", "staging", "production"].includes(values.env ?? "")) {
	console.error(
		`usage: bun run gw:bootstrap --org <name> --env development|staging|production --app <slug> --provider resend --account <ref> --secret-ref <ref>`,
	)
	if (missing.length > 0) console.error(`missing: ${missing.map((m) => `--${m}`).join(", ")}`)
	process.exit(1)
}
const environment = values.env as "development" | "staging" | "production"

const program = Effect.gen(function* () {
	const config = yield* loadConfig(process.env, "migrate")
	const sql = new SQL(Redacted.value(config.databaseUrl), { max: 1 })
	try {
		const db = drizzle({ client: sql })
		const orgId = yield* ensureOrganization(db, values.org!)
		const appId = yield* ensureApplication(db, { orgId, environment, slug: values.app! })
		const accountId = yield* ensureProviderAccount(db, {
			orgId,
			environment,
			provider: values.provider!,
			externalAccountRef: values.account!,
		})
		if (values["api-key-ref"]) yield* setAccountApiKeyRef(db, { accountId, apiKeyRef: values["api-key-ref"], actor: values.actor! })
		const source = yield* createSource(db, { providerAccountId: accountId, secretRef: values["secret-ref"]!, actor: values.actor! })
		const ingressUrl = new URL(`/hooks/${values.provider}/${source.publicId}`, config.publicBaseUrl).toString()
		console.log(
			[
				`organization  ${orgId}`,
				`application   ${appId} (${values.app}, ${environment})`,
				`account       ${accountId} (${values.provider}/${values.account})`,
				`source        ${source.id}`,
				``,
				`Ingress URL (register it as the webhook endpoint at ${values.provider}):`,
				`  ${ingressUrl}`,
				``,
				`Signing secret: set ${envVarForSecretRef(values["secret-ref"]!)} to the provider's webhook signing secret`,
				`(for rotation, list the new value first and keep the old one, space-separated, until cut-over).`,
			].join("\n"),
		)
	} finally {
		yield* Effect.promise(() => sql.close())
	}
})

const exit = await Effect.runPromiseExit(program)
if (exit._tag === "Failure") {
	const error = Cause.squash(exit.cause)
	console.error(`bootstrap failed: ${error instanceof Error ? error.message : String((error as { _tag?: string })._tag ?? error)}`)
	process.exit(1)
}
