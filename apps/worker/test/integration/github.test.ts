/**
 * WG-042 (AIR-1875): the GitHub adapter plugs into the unchanged core (accept → route → deliver). Ownership
 * by repository or organization binding; conflicting bindings and unbound repositories never fan out.
 */
import { SQL } from "bun"
import { createHmac } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect, Redacted } from "effect"
import type { SourceRecord } from "@webhook-gateway/contracts"
import { type DeliveryRequest, makeProviderRegistry, makeTokenIssuer, type TokenIssuer, type TransportResult } from "@webhook-gateway/core"
import { memorySecretStoreLayer } from "@webhook-gateway/core/testing"
import {
	acceptEvent,
	createDestination,
	createSource,
	createSubscription,
	ensureApplication,
	ensureOrganization,
	ensureProviderAccount,
	grantResource,
	importPayloadKeys,
	makePayloadStore,
	runMigrations,
	setDestinationLimits,
} from "@webhook-gateway/db"
import { makeGitHubAdapter } from "@webhook-gateway/provider-github"
import { generateSigningSecret } from "@webhook-gateway/security"
import { createFreshDatabase } from "@webhook-gateway/testing"
import { deliverOnce, routeOnce, type WorkerDeps, type WorkerOptions } from "../../src/worker.ts"

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)
const adapter = makeGitHubAdapter()
const WEBHOOK_SECRET = "github-webhook-test-secret"

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
let db: ReturnType<typeof drizzle>
let payloadDir: string
let payloads: ReturnType<typeof makePayloadStore>
let source: SourceRecord
let accountId: string
let issuer: TokenIssuer
const apps: Record<string, string> = {}
const secrets: Record<string, string> = {}
const requests: DeliveryRequest[] = []

const deps = (): WorkerDeps => ({
	db,
	payloads,
	registry: makeProviderRegistry([adapter]),
	issuer,
	signingSecrets: (ref) => Effect.succeed(secrets[ref] ? [Redacted.make(secrets[ref]!)] : []),
	send: (request) =>
		Effect.sync((): TransportResult => {
			requests.push(request)
			return { _tag: "Response", status: 204, retryAfter: undefined, bodyBytesRead: 0, durationMs: 1 }
		}),
	log: () => {},
	random: () => 0.5,
})
const options: WorkerOptions = {
	relay: { pollMs: 50, batch: 50, leaseMs: 2_000, redispatchAfterMs: 60_000 },
	routing: { concurrency: 1 },
	delivery: { concurrency: 1, leaseMs: 30_000, maxAttempts: 6 },
	recovery: { intervalMs: 1_000, stalledAfterMs: 60_000 },
}

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await run(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 10 })
	db = drizzle({ client: sql })
	payloadDir = await mkdtemp(join(tmpdir(), "wg042-gh-"))
	payloads = makePayloadStore({
		keys: await importPayloadKeys([`k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`]),
		directory: payloadDir,
		minFreeBytes: 0,
	})
	issuer = await run(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32))))
	const orgId = await run(ensureOrganization(db, "Acme"))
	accountId = await run(ensureProviderAccount(db, { orgId, environment: "production", provider: "github", externalAccountRef: "acme" }))
	source = await run(createSource(db, { providerAccountId: accountId, secretRef: "github/prod", actor: "t" }))
	for (const slug of ["ci-bot", "release-notes"]) {
		const appId = await run(ensureApplication(db, { orgId, environment: "production", slug }))
		apps[slug] = appId
		secrets[`sub/${slug}`] = generateSigningSecret()
		const host = `${slug}.acme.example`
		const destination = await run(createDestination(db, { appId, approvedHost: host, actor: "t" }))
		await run(setDestinationLimits(db, destination, { maxConcurrency: 1_000, ratePerSecond: 100_000, failureThreshold: 1_000_000 }))
		await run(
			createSubscription(db, {
				appId,
				sourceId: source.id,
				destinationId: destination,
				url: `https://${host}/hook`,
				secretRef: `sub/${slug}`,
				filter: { eventTypes: ["*"], where: [] },
				actor: "t",
			}),
		)
	}
	// ci-bot owns one repository; release-notes owns the whole "docs" organization.
	await run(grantResource(db, { accountId, appId: apps["ci-bot"]!, resourceKind: "github_repository", externalId: "1296269", actor: "t" }))
	await run(
		grantResource(db, { accountId, appId: apps["release-notes"]!, resourceKind: "github_organization", externalId: "777", actor: "t" }),
	)
})

afterAll(async () => {
	await sql?.close()
	await fresh?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

let counter = 0
/** Verifies a signed GitHub delivery with the real adapter, accepts and routes it. */
const receive = async (event: string, payload: Record<string, unknown>, delivery = `gh-${++counter}`) => {
	const body = JSON.stringify(payload)
	const headers = new Headers({
		"X-GitHub-Event": event,
		"X-GitHub-Delivery": delivery,
		"X-Hub-Signature-256": "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex"),
	})
	const raw = { headers, body: new TextEncoder().encode(body), receivedAt: new Date() }
	const verified = await run(adapter.verify(raw, source).pipe(Effect.provide(memorySecretStoreLayer({ "github/prod": [WEBHOOK_SECRET] }))))
	const accepted = await run(
		acceptEvent(db, {
			source,
			verified,
			outcome: await run(adapter.normalize(verified, source)),
			receivedAt: new Date(),
			rawDigest: new Bun.CryptoHasher("sha256").update(raw.body).digest("hex"),
			payload: await run(payloads.put(raw.body, { scope: `${source.id}:${verified.externalKey}` })),
		}),
	)
	const [work] = await sql`select id from outbox where kind = 'route_event' and entity_id = ${accepted.eventId} and completed_at is null`
	if (work) await run(routeOnce(deps(), options, work.id))
	const deliveries = await sql`
		select d.id, a.slug from deliveries d join applications a on a.id = d.app_id where d.event_id = ${accepted.eventId}`
	for (const d of deliveries) {
		const [open] = await sql`select id from outbox where kind = 'deliver' and entity_id = ${d.id} and completed_at is null`
		if (open) await run(deliverOnce(deps(), options, open.id))
	}
	const [state] = await sql`select routing_state, quarantine_reason, event_type from events where id = ${accepted.eventId}`
	return { ...state, apps: deliveries.map((d: { slug: string }) => d.slug), outcome: accepted }
}

describe("WG-042 GitHub through the unchanged core", () => {
	test("a repository-bound pull_request reaches only its owner, signed and delivered", async () => {
		const result = await receive("pull_request", {
			action: "opened",
			pull_request: { id: 1001 },
			repository: { id: 1296269, full_name: "acme/agt-engine" },
			organization: { id: 9919 },
		})
		expect(result).toMatchObject({ routing_state: "routed", event_type: "com.github.pull_request.opened", apps: ["ci-bot"] })
		const sent = requests.at(-1)!
		expect(sent.url).toBe("https://ci-bot.acme.example/hook")
		expect(JSON.parse(sent.body)).toMatchObject({ type: "com.github.pull_request.opened", subject: "repos/acme/agt-engine" })
	})

	test("an organization binding covers every repository of that organization", async () => {
		const result = await receive("push", {
			ref: "refs/heads/main",
			repository: { id: 55, full_name: "docs/site" },
			organization: { id: 777 },
		})
		expect(result).toMatchObject({ routing_state: "routed", event_type: "com.github.push", apps: ["release-notes"] })
	})

	test("conflicting bindings, unbound repositories and account-level pings never fan out", async () => {
		const conflict = await receive("issues", {
			action: "opened",
			repository: { id: 1296269, full_name: "acme/agt-engine" },
			organization: { id: 777 },
		})
		expect(conflict).toMatchObject({ routing_state: "quarantined", quarantine_reason: "binding_conflict", apps: [] })
		const unbound = await receive("push", { ref: "refs/heads/main", repository: { id: 99, full_name: "other/repo" } })
		expect(unbound).toMatchObject({ routing_state: "quarantined", quarantine_reason: "requires_explicit_grant", apps: [] })
		const ping = await receive("ping", { zen: "Design for failure.", hook_id: 1 })
		expect(ping).toMatchObject({ routing_state: "quarantined", quarantine_reason: "requires_explicit_grant", apps: [] })
	})

	test("the same delivery GUID twice is one event (GitHub redelivery or a replayed capture)", async () => {
		const payload = { action: "closed", pull_request: { id: 1002 }, repository: { id: 1296269, full_name: "acme/agt-engine" } }
		const before = requests.length
		const first = await receive("pull_request", payload, "same-guid")
		const second = await receive("pull_request", payload, "same-guid")
		expect(first.outcome._tag).toBe("Accepted")
		expect(second.outcome._tag).toBe("Duplicate")
		expect(requests.length - before).toBe(1)
	})
})
