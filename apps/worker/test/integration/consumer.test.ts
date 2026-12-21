/**
 * WG-030 (AIR-1863) end-to-end acceptance: the real gateway (routing, claim, signing, HTTP transport) delivers
 * to a consumer built with @webhook-gateway/consumer. The consumer commits its business change, but its
 * acknowledgement arrives after the gateway's timeout (lost ack). The gateway records the attempt as failed
 * and retries the same delivery; the consumer recognizes the duplicate, answers 2xx, and the business effect
 * stays exactly once.
 */
import { SQL, type TransactionSQL } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Duration, Effect, Redacted } from "effect"
import type { ExternalKey } from "@webhook-gateway/contracts"
import { createConsumer, receiptsTableSql, sqlDedupe } from "@webhook-gateway/consumer"
import { makeProviderRegistry, makeTokenIssuer } from "@webhook-gateway/core"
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
} from "@webhook-gateway/db"
import { makeResendAdapter } from "@webhook-gateway/provider-resend"
import { generateSigningSecret } from "@webhook-gateway/security"
import { createFreshDatabase, emailEvent } from "@webhook-gateway/testing"
import { sendWebhook } from "../../src/delivery/transport.ts"
import { deliverOnce, routeOnce, type WorkerDeps, type WorkerOptions } from "../../src/worker.ts"

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)
const adapter = makeResendAdapter()
const GATEWAY_TIMEOUT_MS = 300

let gatewayDb: Awaited<ReturnType<typeof createFreshDatabase>>
let appDb: Awaited<ReturnType<typeof createFreshDatabase>>
let gatewaySql: SQL
let appSql: SQL
let payloadDir: string
let server: ReturnType<typeof Bun.serve>
const subscriptionSecret = generateSigningSecret()
const received: string[] = []
let delayFirstAck = true

beforeAll(async () => {
	gatewayDb = await createFreshDatabase()
	appDb = await createFreshDatabase()
	await run(runMigrations(gatewayDb.url))
	gatewaySql = new SQL(gatewayDb.url, { max: 10 })
	appSql = new SQL(appDb.url, { max: 10 })
	await appSql.unsafe(receiptsTableSql())
	await appSql.unsafe("create table email_events (email_id text not null, type text not null)")

	// The consumer application: one row per business effect, deduplicated in its own transaction.
	const consumer = createConsumer<TransactionSQL>({
		secrets: [subscriptionSecret],
		unknownEvents: "reject",
		dedupe: sqlDedupe(appSql),
		handlers: {
			"com.resend.email.delivered": async (event, { tx }) => {
				await tx`insert into email_events (email_id, type) values (${event.data.email_id}, ${event.type})`
			},
		},
	})
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			received.push(request.headers.get("webhook-id") ?? "")
			const response = await consumer.handle(request)
			if (delayFirstAck) {
				// Committed already; the acknowledgement is lost to the gateway's timeout.
				delayFirstAck = false
				await Bun.sleep(GATEWAY_TIMEOUT_MS * 3)
			}
			return response
		},
	})
	payloadDir = await mkdtemp(join(tmpdir(), "wg030-"))
})

afterAll(async () => {
	server?.stop(true)
	await gatewaySql?.close()
	await appSql?.close()
	await gatewayDb?.drop()
	await appDb?.drop()
	await rm(payloadDir, { recursive: true, force: true })
})

test("a lost acknowledgement causes a repeat request without a duplicate business effect", async () => {
	const db = drizzle({ client: gatewaySql })
	const payloads = makePayloadStore({
		keys: await importPayloadKeys([`k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`]),
		directory: payloadDir,
		minFreeBytes: 0,
	})
	const orgId = await run(ensureOrganization(db, "Acme"))
	const appId = await run(ensureApplication(db, { orgId, environment: "production", slug: "agt-engine" }))
	const accountId = await run(
		ensureProviderAccount(db, { orgId, environment: "production", provider: "resend", externalAccountRef: "team" }),
	)
	const source = await run(createSource(db, { providerAccountId: accountId, secretRef: "resend/prod", actor: "t" }))
	const emailId = crypto.randomUUID()
	await run(grantResource(db, { accountId, appId, resourceKind: "email", externalId: emailId, actor: "t" }))
	const destination = await run(createDestination(db, { appId, approvedHost: "consumer.test", actor: "t" }))
	await run(
		createSubscription(db, {
			appId,
			sourceId: source.id,
			destinationId: destination,
			url: "https://consumer.test/webhooks/gateway",
			secretRef: "sub/app",
			filter: { eventTypes: ["*"], where: [] },
			actor: "t",
		}),
	)

	const deps: WorkerDeps = {
		db,
		payloads,
		registry: makeProviderRegistry([adapter]),
		issuer: await run(makeTokenIssuer(crypto.getRandomValues(new Uint8Array(32)))),
		signingSecrets: () => Effect.succeed([Redacted.make(subscriptionSecret)]),
		// The real HTTP transport; only the approved https host is pointed at the local plain-HTTP receiver.
		send: (request) =>
			sendWebhook(
				{ ...request, url: request.url.replace("https://consumer.test", `http://127.0.0.1:${server.port}`) },
				{ timeout: Duration.millis(GATEWAY_TIMEOUT_MS), allowInsecureHttp: true },
			),
		log: () => {},
		random: () => 0.5,
	}
	const options: WorkerOptions = {
		relay: { pollMs: 50, batch: 50, leaseMs: 2_000, redispatchAfterMs: 60_000 },
		routing: { concurrency: 1 },
		delivery: { concurrency: 1, leaseMs: 30_000, maxAttempts: 6 },
		recovery: { intervalMs: 1_000, stalledAfterMs: 60_000 },
	}

	// Provider event accepted and routed by the gateway.
	const body = new TextEncoder().encode(emailEvent("email.delivered", emailId))
	const verified = { externalKey: "msg_wg030" as ExternalKey, signedAt: new Date(), body }
	const accepted = await run(
		acceptEvent(db, {
			source,
			verified,
			outcome: await run(adapter.normalize(verified, source)),
			receivedAt: new Date(),
			rawDigest: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
			payload: await run(payloads.put(body, { scope: `${source.id}:msg_wg030` })),
		}),
	)
	const [routeWork] = await gatewaySql`select id from outbox where kind = 'route_event' and entity_id = ${accepted.eventId}`
	await run(routeOnce(deps, options, routeWork.id))
	const [delivery] = await gatewaySql`select id from deliveries where event_id = ${accepted.eventId}`
	const deliverNow = async () => {
		await gatewaySql`update deliveries set due_at = now() - interval '1 second' where id = ${delivery.id}`
		const [work] = await gatewaySql`select id from outbox where kind = 'deliver' and entity_id = ${delivery.id} and completed_at is null`
		return run(deliverOnce(deps, options, work.id))
	}

	// Attempt 1: the consumer commits, but the gateway times out waiting for the acknowledgement.
	expect(await deliverNow()).toBe("Retry")
	// Attempt 2 (the scheduled retry, brought forward): same delivery id, the consumer answers "duplicate".
	expect(await deliverNow()).toBe("Delivered")

	expect(received).toEqual([delivery.id, delivery.id])
	const effects = await appSql`select email_id, type from email_events`
	expect(effects).toEqual([{ email_id: emailId, type: "com.resend.email.delivered" }])
	const attempts =
		await gatewaySql`select attempt_number, outcome, error_code, http_status from delivery_attempts where delivery_id = ${delivery.id} order by attempt_number`
	expect(attempts).toEqual([
		{ attempt_number: 1, outcome: "retryable", error_code: "network_timeout", http_status: null },
		{ attempt_number: 2, outcome: "delivered", error_code: null, http_status: 200 },
	])
}, 30_000)
