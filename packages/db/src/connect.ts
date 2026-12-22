/**
 * Connect a project (application) to an existing provider source: the single implementation behind both the
 * `gw:subscribe` CLI and the dashboard's "Connect project" form. No provider endpoint is created.
 *
 * One transaction: validate → find the source → ensure the application → approve (or reuse) the destination
 * host → optional ownership binding → subscription (+ audit inside createSubscription). Signing secrets are
 * references only; the value lives in the secret store (`SECRET_<REF>`), never in the database.
 */
import { and, eq, sql } from "drizzle-orm"
import { Effect, Option } from "effect"
import type { DatabaseUnavailable, Environment } from "@webhook-gateway/contracts"
import { envVarForSecretRef } from "@webhook-gateway/security"
import { type Db, query } from "./client.ts"
import { grantResource } from "./ownership.ts"
import * as t from "./schema.ts"
import { ensureApplication, findSourceByPublicId } from "./sources.ts"
import { createDestination, createSubscription } from "./subscriptions.ts"

/** Ownership binding kinds a subscription may claim, by provider. */
export const OWNERSHIP_KINDS = {
	elevenlabs: ["agent", "voice", "flows_template_run", "flows_generation", "reception_workspace"],
	github: ["github_repository", "github_organization", "github_installation"],
} as const satisfies Record<string, ReadonlyArray<string>>

export interface ConnectProjectInput {
	readonly org: string
	readonly environment: Environment
	readonly app: string
	readonly sourcePublicId: string
	readonly url: string
	readonly approvedHost: string
	readonly secretRef: string
	readonly eventTypes: ReadonlyArray<string>
	readonly actor: string
	readonly ownership?: { readonly kind: string; readonly id: string }
}

export type ConnectRejection =
	| "invalid_url"
	| "invalid_app"
	| "invalid_secret_ref"
	| "invalid_event_types"
	| "invalid_actor"
	| "invalid_ownership"
	| "unknown_source"
	| "source_unavailable"
	| "scope_mismatch"
	| "inactive_app"
	| "duplicate_target"
	| "secret_ref_in_use"
	| "ownership_conflict"

export type ConnectResult =
	| {
			readonly _tag: "Connected"
			readonly appId: string
			readonly subscriptionId: string
			readonly versionId: string
			/** Where the signing secret's value must be configured (gateway) and handed to the app. */
			readonly secretVariable: string
	  }
	| { readonly _tag: "Rejected"; readonly reason: ConnectRejection }

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/
const EVENT_TYPE = /^[a-z0-9._-]+$/
const reject = (reason: ConnectRejection): ConnectResult => ({ _tag: "Rejected", reason })

class Abort extends Error {
	constructor(readonly reason: ConnectRejection) {
		super(reason)
	}
}

/** Pure input checks, shared by the CLI and the dashboard (no database access). */
export const validateConnectInput = (
	input: ConnectProjectInput,
	options: { readonly allowPorts?: boolean } = {},
): ConnectRejection | undefined => {
	if (!SLUG.test(input.app)) return "invalid_app"
	if (!input.actor.trim() || input.actor.length > 200) return "invalid_actor"
	if (!URL.canParse(input.url)) return "invalid_url"
	const target = new URL(input.url)
	if (
		target.protocol !== "https:" ||
		target.hostname !== input.approvedHost ||
		target.username ||
		target.password ||
		target.search ||
		target.hash ||
		(target.port && !options.allowPorts)
	)
		return "invalid_url"
	const prefix = `subscriptions/${input.environment}/${input.app}/`
	if (!/^subscriptions\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+$/.test(input.secretRef) || !input.secretRef.startsWith(prefix))
		return "invalid_secret_ref"
	if (input.eventTypes.length === 0 || input.eventTypes.length > 100 || input.eventTypes.some((type) => !EVENT_TYPE.test(type)))
		return "invalid_event_types"
	if (input.ownership && !/^[a-zA-Z0-9_-]{1,200}$/.test(input.ownership.id)) return "invalid_ownership"
	return undefined
}

export const connectProject = (
	db: Db,
	input: ConnectProjectInput,
	options: { readonly allowPorts?: boolean } = {},
): Effect.Effect<ConnectResult, DatabaseUnavailable> =>
	query("connect_project", async (): Promise<ConnectResult> => {
		const invalid = validateConnectInput(input, options)
		if (invalid) return reject(invalid)
		const target = new URL(input.url)
		try {
			return await db.transaction(async (tx): Promise<ConnectResult> => {
				// Secret references are normalized to uppercase environment names. Serialize registrations for that
				// name across organizations and reject reuse: every subscription signs with its own key.
				const variable = envVarForSecretRef(input.secretRef)
				await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${variable},0))`)
				const [collision] = await tx
					.select({ id: t.subscriptionVersions.id })
					.from(t.subscriptionVersions)
					.where(
						sql`'SECRET_' || trim(both '_' from regexp_replace(upper(${t.subscriptionVersions.secretRef}), '[^A-Z0-9]+', '_', 'g')) = ${variable}`,
					)
					.limit(1)
				if (collision) throw new Abort("secret_ref_in_use")

				const found = await Effect.runPromise(findSourceByPublicId(tx, input.sourcePublicId))
				if (Option.isNone(found)) throw new Abort("unknown_source")
				const src = found.value
				if (src.environment !== input.environment || src.status !== "active") throw new Abort("source_unavailable")
				if (input.eventTypes.some((type) => !type.startsWith(`com.${src.provider}.`))) throw new Abort("invalid_event_types")
				if (input.ownership) {
					const kinds = (OWNERSHIP_KINDS as Record<string, ReadonlyArray<string>>)[src.provider] ?? []
					const numeric = src.provider === "github" ? /^[1-9][0-9]{0,19}$/.test(input.ownership.id) : true
					if (!kinds.includes(input.ownership.kind) || !numeric) throw new Abort("invalid_ownership")
				}

				const [organization] = await tx
					.select()
					.from(t.organizations)
					.where(and(eq(t.organizations.id, src.orgId), eq(t.organizations.name, input.org)))
					.for("update")
				if (!organization) throw new Abort("scope_mismatch")
				const appId = await Effect.runPromise(ensureApplication(tx, { orgId: src.orgId, environment: input.environment, slug: input.app }))
				const [application] = await tx.select().from(t.applications).where(eq(t.applications.id, appId)).for("update")
				if (application?.status !== "active") throw new Abort("inactive_app")

				const [existing] = await tx
					.select()
					.from(t.destinations)
					.where(and(eq(t.destinations.appId, appId), eq(t.destinations.approvedHost, input.approvedHost)))
				const destinationId =
					existing?.id ?? (await Effect.runPromise(createDestination(tx, { appId, approvedHost: input.approvedHost, actor: input.actor })))
				const [duplicate] = await tx
					.select({ id: t.subscriptions.id })
					.from(t.subscriptions)
					.innerJoin(t.subscriptionVersions, eq(t.subscriptionVersions.id, t.subscriptions.activeVersionId))
					.where(and(eq(t.subscriptions.appId, appId), eq(t.subscriptions.sourceId, src.id), eq(t.subscriptionVersions.url, target.href)))
				if (duplicate) throw new Abort("duplicate_target")

				if (input.ownership) {
					const grant = await Effect.runPromise(
						grantResource(tx, {
							accountId: src.providerAccountId,
							appId,
							resourceKind: input.ownership.kind,
							externalId: input.ownership.id,
							actor: input.actor,
						}),
					)
					if (grant.row.appId !== appId) throw new Abort("ownership_conflict")
				}
				const created = await Effect.runPromise(
					createSubscription(tx, {
						appId,
						sourceId: src.id,
						destinationId,
						url: target.href,
						secretRef: input.secretRef,
						actor: input.actor,
						filter: { eventTypes: [...input.eventTypes], where: [] },
					}),
				)
				return { _tag: "Connected", appId, ...created, secretVariable: variable }
			})
		} catch (error) {
			if (error instanceof Abort) return reject(error.reason)
			throw error
		}
	})
