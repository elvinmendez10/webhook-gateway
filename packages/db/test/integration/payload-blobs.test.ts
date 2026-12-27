/**
 * PAYLOAD_STORE=postgres (deployments without a shared disk, e.g. Vercel): large ciphertext lives in payload_blobs,
 * round-trips through the same envelope, keeps integrity checks, and only unreferenced old rows are swept.
 */
import { SQL } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { createFreshDatabase } from "@webhook-gateway/testing"
import { runMigrations } from "../../src/migrations.ts"
import { cleanupOrphanPayloadBlobs, importPayloadKeys, makePayloadStore, makePostgresBlobBackend } from "../../src/payloads.ts"

let fresh: Awaited<ReturnType<typeof createFreshDatabase>>
let sql: SQL
const keyValue = `k1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`
const big = (n: number) => new TextEncoder().encode("a".repeat(n))
const scope = "src-1:msg_1"

beforeAll(async () => {
	fresh = await createFreshDatabase()
	await Effect.runPromise(runMigrations(fresh.url))
	sql = new SQL(fresh.url, { max: 4 })
})
afterAll(async () => {
	await sql?.close()
	await fresh?.drop()
})

const store = async () =>
	makePayloadStore({
		keys: await importPayloadKeys([keyValue]),
		directory: "/nonexistent-never-used",
		backend: makePostgresBlobBackend(sql),
		inlineMaxBytes: 1024,
	})

describe("postgres payload blobs", () => {
	test("large and forced payloads are stored as encrypted rows and round-trip", async () => {
		const payloads = await store()
		const large = await Effect.runPromise(payloads.put(big(4096), { scope }))
		const forced = await Effect.runPromise(payloads.put(big(10), { scope, forceFile: true }))
		expect(large._tag).toBe("File")
		expect(forced._tag).toBe("File")
		if (large._tag !== "File") throw new Error("expected a blob")
		const [row] = await sql`select ciphertext from payload_blobs where ref = ${large.ref}`
		expect(new TextDecoder().decode(row.ciphertext)).not.toContain("aaaaaaaa")
		expect(await Effect.runPromise(payloads.get(large, { scope }))).toEqual(big(4096))
		expect(await Effect.runPromise(payloads.get(forced, { scope }))).toEqual(big(10))
	})

	test("a different scope fails integrity; a missing row is storage-unavailable", async () => {
		const payloads = await store()
		const stored = await Effect.runPromise(payloads.put(big(2048), { scope }))
		const wrongScope = await Effect.runPromiseExit(payloads.get(stored, { scope: "src-2:msg_1" }))
		expect(Exit.isFailure(wrongScope) && JSON.stringify(wrongScope.cause)).toContain("PayloadIntegrityError")
		const missing = await Effect.runPromiseExit(payloads.get({ _tag: "File", ref: "f".repeat(40) }, { scope }))
		expect(Exit.isFailure(missing) && JSON.stringify(missing.cause)).toContain("StorageUnavailable")
	})

	test("discardUncommitted removes a row that lost a deduplication race", async () => {
		const payloads = await store()
		const stored = await Effect.runPromise(payloads.put(big(2048), { scope }))
		if (stored._tag !== "File") throw new Error("expected a blob")
		await Effect.runPromise(payloads.discardUncommitted!(stored.ref))
		expect((await sql`select 1 from payload_blobs where ref = ${stored.ref}`).length).toBe(0)
	})

	test("cleanup deletes only old rows that nothing references", async () => {
		const payloads = await store()
		const old = await Effect.runPromise(payloads.put(big(2048), { scope }))
		const recent = await Effect.runPromise(payloads.put(big(2048), { scope }))
		if (old._tag !== "File" || recent._tag !== "File") throw new Error("expected blobs")
		await sql`update payload_blobs set created_at = now() - interval '2 days' where ref = ${old.ref}`
		expect(await cleanupOrphanPayloadBlobs(sql, 24 * 60 * 60_000)).toBeGreaterThanOrEqual(1)
		expect((await sql`select 1 from payload_blobs where ref = ${old.ref}`).length).toBe(0)
		expect((await sql`select 1 from payload_blobs where ref = ${recent.ref}`).length).toBe(1)
	})
})
