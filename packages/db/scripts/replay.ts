/**
 * Replays a finished delivery (WG-029) as an organization administrator: same delivery id (same webhook-id), same
 * pinned subscription revision, a new attempt cycle. Audited with the actor and reason.
 *   bun run gw:replay --delivery <uuid> --reason "endpoint fixed" [--actor you@company]
 * The dashboard's Replay button copies this command; run it against production with infra/vercel/prod-ops.sh.
 */
import { parseArgs } from "node:util"
import { SQL } from "bun"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Cause, Effect, Redacted } from "effect"
import type { Environment } from "@webhook-gateway/contracts"
import { loadConfig } from "@webhook-gateway/config"
import { replayDelivery } from "../src/operations.ts"
import * as t from "../src/schema.ts"

const { values } = parseArgs({
	options: {
		delivery: { type: "string" },
		reason: { type: "string" },
		actor: { type: "string", default: process.env.USER ?? "cli" },
	},
})
if (!values.delivery || !values.reason) {
	console.error('usage: bun run gw:replay --delivery <uuid> --reason "why" [--actor you]')
	process.exit(1)
}

const program = Effect.gen(function* () {
	const config = yield* loadConfig(process.env, "migrate")
	const sql = new SQL(Redacted.value(config.databaseUrl), { max: 1 })
	try {
		const db = drizzle({ client: sql })
		const [scope] = yield* Effect.promise(() =>
			db
				.select({ orgId: t.applications.orgId, environment: t.applications.environment })
				.from(t.deliveries)
				.innerJoin(t.applications, eq(t.applications.id, t.deliveries.appId))
				.where(eq(t.deliveries.id, values.delivery!)),
		)
		if (!scope) return yield* Effect.fail(new Error("delivery not found"))
		const result = yield* replayDelivery(db, {
			actor: { kind: "admin", id: values.actor!, orgId: scope.orgId, environment: scope.environment as Environment },
			deliveryId: values.delivery!,
			reason: values.reason!,
			idempotencyKey: `cli-${crypto.randomUUID()}`,
			now: new Date(),
		})
		if (result._tag === "Rejected") return yield* Effect.fail(new Error(`replay rejected: ${result.reason}`))
		console.log(`replayed delivery ${result.deliveryId} (cycle ${result.cycle})`)
	} finally {
		yield* Effect.promise(() => sql.close())
	}
})

const exit = await Effect.runPromiseExit(program)
if (exit._tag === "Failure") {
	const error = Cause.squash(exit.cause)
	console.error(`replay failed: ${error instanceof Error ? error.message : String(error)}`)
	process.exit(1)
}
