/**
 * The management API without any listener or ingress, for the hosted dashboard (apps/dashboard/src/vercel.ts).
 * It runs in the dashboard's own process and is called in-process, so it is never reachable from the network.
 * It connects with the dashboard database role (infra/dashboard-grants.sql), needs no payload or correlation keys,
 * and cannot see the gateway's provider or subscription secrets, so `secretConfigured` reports false there.
 */
import { Cause, Effect, Redacted } from "effect"
import { type GatewayConfigShape, loadConfig } from "@webhook-gateway/config"
import { makeProviderRegistry } from "@webhook-gateway/core"
import { checkSchemaReady, connectProject, makeDashboardQueries, openSql } from "@webhook-gateway/db"
import { makeElevenLabsAdapter } from "@webhook-gateway/provider-elevenlabs"
import { makeGitHubAdapter } from "@webhook-gateway/provider-github"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { StartupError } from "./gateway.ts"
import { makeManagementApp } from "./management-app.ts"
import type { CheckStatus } from "./types.ts"

export const createManagementService = async (env: Readonly<Record<string, string | undefined>>) => {
	const configExit = await Effect.runPromiseExit(loadConfig(env, "api"))
	if (configExit._tag === "Failure") {
		const error = Cause.squash(configExit.cause)
		throw new StartupError(error instanceof Error ? error.message : "invalid configuration")
	}
	const config: GatewayConfigShape = configExit.value
	const tokens = (env.SECRET_MANAGEMENT_API_TOKEN ?? "").split(/\s+/).filter(Boolean)
	const [token] = tokens
	if (!token) throw new StartupError("required secret is not configured: management/api-token")

	const sql = openSql(Redacted.value(config.databaseUrl), {
		max: config.databasePoolMax,
		idleTimeout: 30,
		connectionTimeout: 5,
		ca: config.databaseCaCert,
	})
	const db = drizzle({ client: sql })
	const registry = makeProviderRegistry([makeResendAdapter(), makeElevenLabsAdapter(), makeGitHubAdapter()])

	const app = makeManagementApp({
		environment: config.environment,
		providers: registry.providers,
		publicBaseUrl: config.publicBaseUrl.href.replace(/\/+$/, ""),
		tokens: async () => tokens,
		probes: {
			database: async (): Promise<CheckStatus> =>
				(await Effect.runPromise(checkSchemaReady(sql)).catch(() => undefined))?.ready ? "up" : "down",
			redis: async (): Promise<CheckStatus> => "down",
		},
		dashboard: makeDashboardQueries(db),
		operations: {
			connect: (input) => connectProject(db, input),
			// The gateway's secrets live only in the gateway deployment.
			secretConfigured: async () => false,
		},
	})

	return {
		config,
		/** Calls the management API in-process as a trusted local caller. */
		fetch: (request: Request) => app.fetch(request, { remoteAddress: "127.0.0.1" }),
		token,
		close: () => sql.close(),
	}
}
