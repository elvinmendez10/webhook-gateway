// Executed inside the disposable API container from packages/db so workspace imports resolve.
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql/postgres"
import { Effect } from "effect"
import {
	ensureOrganization,
	ensureApplication,
	ensureProviderAccount,
	createSource,
	grantResource,
	createDestination,
	createSubscription,
	setDestinationLimits,
} from "../../src/index.ts"
if (process.env.NODE_ENV !== "test" || new URL(process.env.DATABASE_URL!).hostname !== "db") throw Error("isolated test database required")
const sql = new SQL(process.env.DATABASE_URL!)
const db = drizzle({ client: sql })
const run = Effect.runPromise
const actor = "rehearsal"
const environment = "development"
const orgId = await run(ensureOrganization(db, "Rehearsal"))
const appId = await run(ensureApplication(db, { orgId, environment, slug: "pilot" }))
const second = await run(ensureApplication(db, { orgId, environment, slug: "second" }))
const observer = await run(ensureApplication(db, { orgId, environment, slug: "observer" }))
const targets = []
for (const owner of [appId, observer]) {
	const destinationId = await run(createDestination(db, { appId: owner, approvedHost: "receiver", actor }))
	await run(setDestinationLimits(db, destinationId, { maxConcurrency: 12, ratePerSecond: 10000, failureThreshold: 10 }))
	targets.push({ owner, destinationId })
}
const ids: Record<string, string> = {}
for (const provider of ["resend", "elevenlabs"]) {
	const accountId = await run(ensureProviderAccount(db, { orgId, environment, provider, externalAccountRef: "isolated" }))
	const source = await run(createSource(db, { providerAccountId: accountId, secretRef: provider, actor }))
	ids[provider] = source.publicId
	const email = provider === "resend"
	if (email) {
		ids.secondEmail = crypto.randomUUID()
		await run(grantResource(db, { accountId, appId: second, resourceKind: "email", externalId: ids.secondEmail, actor }))
		await run(
			grantResource(db, {
				accountId,
				appId,
				resourceKind: "email",
				externalId: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c",
				actor,
			}),
		)
	}
	for (const { owner, destinationId } of targets) {
		if (owner === appId) continue
		await run(
			createSubscription(db, {
				appId: owner,
				sourceId: source.id,
				destinationId,
				url: "https://receiver:4443/hook",
				secretRef: "sink",
				filter: { eventTypes: ["*"], where: [] },
				actor,
			}),
		)
	}
}
console.log(JSON.stringify(ids))
await sql.close()
