/**
 * Issues an application API key for the /v1 app API (WG-016). The key is printed ONCE; only its digest is stored.
 *   bun run gw:app-key --org "AI Robotix" --env production --app agt-engine [--actor you@company]
 */
import { parseArgs } from "node:util"
import { SQL } from "bun"
import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Cause, Effect, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import { issueAppKey } from "../src/apps.ts"
import * as t from "../src/schema.ts"

const { values } = parseArgs({
	options: {
		org: { type: "string" },
		env: { type: "string" },
		app: { type: "string" },
		actor: { type: "string", default: process.env.USER ?? "cli" },
	},
})
if (!values.org || !values.env || !values.app) {
	console.error("usage: bun run gw:app-key --org <name> --env development|staging|production --app <slug>")
	process.exit(1)
}

const program = Effect.gen(function* () {
	const config = yield* loadConfig(process.env, "migrate")
	const sql = new SQL(Redacted.value(config.databaseUrl), { max: 1 })
	try {
		const db = drizzle({ client: sql })
		const [app] = yield* Effect.promise(() =>
			db
				.select({ id: t.applications.id })
				.from(t.applications)
				.innerJoin(t.organizations, eq(t.organizations.id, t.applications.orgId))
				.where(
					and(eq(t.organizations.name, values.org!), eq(t.applications.environment, values.env!), eq(t.applications.slug, values.app!)),
				),
		)
		if (!app) return yield* Effect.fail(new Error("application not found (create it with gw:bootstrap)"))
		const issued = yield* issueAppKey(db, { appId: app.id, actor: values.actor! })
		console.log(`credential  ${issued.credentialId}\n\nApp API key (shown once, store it in the app's secrets):\n  ${issued.key}`)
	} finally {
		yield* Effect.promise(() => sql.close())
	}
})

const exit = await Effect.runPromiseExit(program)
if (exit._tag === "Failure") {
	const error = Cause.squash(exit.cause)
	console.error(`app key failed: ${error instanceof Error ? error.message : String(error)}`)
	process.exit(1)
}
