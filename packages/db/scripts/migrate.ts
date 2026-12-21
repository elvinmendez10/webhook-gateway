/**
 * Dedicated migration command: `bun run --cwd packages/db migrate` (or `bun run db:migrate` at the root).
 * Reads DATABASE_URL through the validated config (role "migrate"); never prints the URL.
 */
import { Cause, Effect, Redacted } from "effect"
import { loadConfig } from "@webhook-gateway/config"
import { runMigrations } from "../src/migrations.ts"

const program = Effect.gen(function* () {
	const config = yield* loadConfig(process.env, "migrate")
	const result = yield* runMigrations(Redacted.value(config.databaseUrl))
	console.log(`migrations: ${result.applied} applied, ${result.total} total`)
})

const exit = await Effect.runPromiseExit(program)
if (exit._tag === "Failure") {
	// Config errors list keys only and DatabaseUnavailable carries no connection details, so this is safe to print.
	const error = Cause.squash(exit.cause)
	console.error(`migration failed: ${error instanceof Error ? error.message : String(error)}`)
	process.exit(1)
}
