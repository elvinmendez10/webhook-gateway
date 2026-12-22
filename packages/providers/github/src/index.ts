/**
 * WG-042 (AIR-1875) GitHub provider adapter: repository, organization and GitHub App webhooks.
 *
 * Identity: `<X-GitHub-Event>:<X-GitHub-Delivery>`. The delivery GUID identifies one event; it is the dedupe
 * key per source. GitHub does not retry automatically (redelivery is manual) and its docs do not say whether
 * a manual redelivery keeps the GUID: if it does, the gateway deduplicates it; if not, consumers deduplicate
 * on the business key (for example the push `after` commit or `pull_request.id` + `action`).
 *
 * Type: `com.github.<event>` or `com.github.<event>.<action>` (e.g. `com.github.pull_request.opened`).
 * Ownership hints, most specific first; an app may be bound at any of these levels, and two different
 * bound owners for the same event quarantine it (binding conflict):
 *   repository.id → github_repository, organization.id → github_organization, installation.id → github_installation.
 * Events without any of them (e.g. some account-level App events) need an explicit grant.
 */
import { Effect } from "effect"
import {
	type ExternalKey,
	NORMALIZED_EVENT_SCHEMA_VERSION,
	type NormalizeOutcome,
	type OwnershipHint,
	type ProviderAdapter,
	type ProviderName,
	type QuarantinedEvent,
} from "@webhook-gateway/contracts"
import type { SecretStore } from "@webhook-gateway/core"
import { verifyGitHubWebhook } from "./verify.ts"

export const GITHUB_PROVIDER = "github" as const
const provider = GITHUB_PROVIDER as ProviderName
/** GitHub caps payloads at 25 MB and drops larger ones itself. */
export const GITHUB_MAX_BODY_BYTES = 25 * 1024 * 1024

const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const numericId = (v: unknown): string | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? String(v) : undefined)

const parse = (body: Uint8Array): unknown => {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
	} catch {
		return undefined
	}
}

/** Splits the identity written by verify back into event name and delivery GUID. */
const splitKey = (key: string) => {
	const at = key.indexOf(":")
	return { event: key.slice(0, at), delivery: key.slice(at + 1) }
}

type Parsed =
	| { readonly reason: QuarantinedEvent["reason"]; readonly paths: ReadonlyArray<string> }
	| {
			readonly reason?: undefined
			readonly type: string
			readonly subject: string | undefined
			readonly data: Record<string, unknown>
			readonly hints: ReadonlyArray<OwnershipHint>
	  }

const validate = (event: string, value: unknown): Parsed => {
	if (value === undefined) return { reason: "invalid_json", paths: [] }
	if (!record(value)) return { reason: "invalid_envelope", paths: ["$"] }
	const action = value.action
	if (action !== undefined && (typeof action !== "string" || !/^[a-z_]{1,64}$/.test(action)))
		return { reason: "invalid_schema", paths: ["action"] }
	const repository = record(value.repository) ? value.repository : undefined
	const organization = record(value.organization) ? value.organization : undefined
	const installation = record(value.installation) ? value.installation : undefined
	const hints: OwnershipHint[] = []
	const repo = numericId(repository?.id)
	const org = numericId(organization?.id)
	const inst = numericId(installation?.id)
	if (repository && !repo) return { reason: "invalid_schema", paths: ["repository.id"] }
	if (repo) hints.push({ kind: "provider_resource", resourceKind: "github_repository", externalId: repo })
	if (org) hints.push({ kind: "provider_resource", resourceKind: "github_organization", externalId: org })
	if (inst) hints.push({ kind: "provider_resource", resourceKind: "github_installation", externalId: inst })
	if (hints.length === 0) hints.push({ kind: "account" })
	const fullName = typeof repository?.full_name === "string" ? repository.full_name : undefined
	return {
		type: action ? `${event}.${action}` : event,
		subject: fullName ? `repos/${fullName}` : undefined,
		data: value,
		hints,
	}
}

export const makeGitHubAdapter = ({ maxBodyBytes = GITHUB_MAX_BODY_BYTES } = {}): ProviderAdapter<SecretStore> => ({
	provider,
	maxBodyBytes,
	verify: (request, source) =>
		Effect.gen(function* () {
			const { delivery, event } = yield* verifyGitHubWebhook(request, source.secretRef)
			return { body: request.body, signedAt: undefined, externalKey: `${event}:${delivery}` as ExternalKey }
		}),
	normalize: (verified, source) =>
		Effect.sync((): NormalizeOutcome => {
			const { event } = splitKey(verified.externalKey)
			const parsed = validate(event, parse(verified.body))
			const common = { schemaVersion: NORMALIZED_EVENT_SCHEMA_VERSION, externalKey: verified.externalKey, provider, sourceId: source.id }
			if (parsed.reason !== undefined)
				return { _tag: "Quarantined", record: { ...common, providerEventType: event, reason: parsed.reason, paths: parsed.paths } }
			return {
				_tag: "Normalized",
				event: {
					...common,
					providerEventType: parsed.type,
					eventType: `com.github.${parsed.type}`,
					family: event,
					...(parsed.subject !== undefined ? { subject: parsed.subject } : {}),
					data: parsed.data,
					hints: parsed.hints,
				},
			}
		}),
	ownershipHints: (event) => event.hints,
})
