/** Private operator CLI. Only the named subscription may change. No provider-side mutation. */
import { parseArgs } from "node:util"
import { SQL } from "bun"
import { Effect, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"

const { values } = parseArgs({
	options: {
		subscription: { type: "string" },
		app: { type: "string" },
		env: { type: "string" },
		source: { type: "string" },
		action: { type: "string", default: "status" },
		actor: { type: "string" },
	},
})
const { subscription, app, env, source, action, actor } = values
const config = await Effect.runPromise(loadConfig(process.env, "migrate"))
const expected = config.environment === "test" ? "development" : config.environment
if (
	!subscription ||
	!app ||
	!source ||
	env !== expected ||
	!["status", "pause", "resume"].includes(action) ||
	(action !== "status" && !actor?.trim())
) {
	console.error(
		"Expected --subscription UUID --app SLUG --source PUBLIC_ID --env RUNTIME_ENV [--action status|pause|resume --actor OPERATOR]",
	)
	process.exit(1)
}
const sql = new SQL(Redacted.value(config.databaseUrl), { max: 1, connectionTimeout: 3 })
try {
	const result = await sql.begin(async (tx) => {
		const [row] =
			await tx`select s.id,s.org_id,s.enabled,s.active_version_id,a.status as app_status,src.status as source_status,d.enabled as destination_enabled,pa.provider
 from subscriptions s join applications a on a.id=s.app_id
 join sources src on src.id=s.source_id join provider_accounts pa on pa.id=src.provider_account_id
 join subscription_versions v on v.id=s.active_version_id join destinations d on d.id=v.destination_id
 where s.id=${subscription} and s.environment=${env} and a.slug=${app} and src.public_id=${source} for update of s,src,d,a`
		if (!row) throw Error("scope mismatch")
		const enabled = action === "status" ? row.enabled : action === "resume"
		if (action === "resume" && (row.app_status !== "active" || !row.destination_enabled || row.source_status !== "active"))
			throw Error("inactive source or destination")
		const changed = enabled !== row.enabled
		if (changed) {
			await tx`update subscriptions set enabled=${enabled} where id=${subscription}`
			await tx`insert into audit_log(org_id,actor,action,target_type,target_id) values(${row.org_id},${actor!},${"subscription." + action},'subscription',${subscription})`
		}
		const states =
			await tx`select state,count(*)::int as total from deliveries where subscription_id=${subscription} group by state order by state`
		return {
			subscription,
			app,
			env,
			provider: row.provider,
			revision: row.active_version_id,
			appStatus: row.app_status,
			sourceStatus: row.source_status,
			destinationEnabled: row.destination_enabled,
			enabled,
			changed,
			states,
		}
	})
	console.log(JSON.stringify(result))
} catch {
	console.error(
		"Cutover operation failed. Verify scope, database availability, source and destination status. Recheck status before retrying.",
	)
	process.exitCode = 1
} finally {
	await sql.close()
}
