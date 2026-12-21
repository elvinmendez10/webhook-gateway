/**
 * WG-010 acceptance (no database needed): write failure prevents acknowledgement (StorageUnavailable);
 * invalid file integrity quarantines (PayloadIntegrityError); a restart keeps valid references readable;
 * orphan cleanup never deletes a referenced file.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { cleanupOrphanPayloads, importPayloadKeys, makePayloadStore } from "../../src/payloads.ts"

const keyValue = (id: string) => `${id}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`
const [k1, k2] = [keyValue("k1"), keyValue("k2")]
const dirs: string[] = []
const tempDir = async () => {
	const dir = await mkdtemp(join(tmpdir(), "wg-payloads-"))
	dirs.push(dir)
	return dir
}
afterAll(async () => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))))

const big = (n: number) => new TextEncoder().encode("a".repeat(n))
const scope = "src-1:msg_1"

describe("payload encryption", () => {
	test("small payloads are inline ciphertext; large ones are files; both round-trip", async () => {
		const store = makePayloadStore({
			keys: await importPayloadKeys([k1]),
			directory: await tempDir(),
			inlineMaxBytes: 1024,
			minFreeBytes: 0,
		})
		const small = new TextEncoder().encode('{"type":"email.sent","to":"user@example.com"}')
		const inline = await Effect.runPromise(store.put(small, { scope }))
		expect(inline._tag).toBe("Inline")
		if (inline._tag === "Inline") expect(new TextDecoder().decode(inline.ciphertext)).not.toContain("user@example.com")
		expect(await Effect.runPromise(store.get(inline, { scope }))).toEqual(small)

		const file = await Effect.runPromise(store.put(big(4096), { scope }))
		expect(file._tag).toBe("File")
		if (file._tag === "File") expect(file.ref).toMatch(/^[0-9a-f]{40}$/)
		expect(await Effect.runPromise(store.get(file, { scope }))).toEqual(big(4096))
	})

	test("tampering, a different scope, or an unknown key fail integrity (quarantine, never deliver)", async () => {
		const dir = await tempDir()
		const store = makePayloadStore({ keys: await importPayloadKeys([k1]), directory: dir, inlineMaxBytes: 16, minFreeBytes: 0 })
		const stored = await Effect.runPromise(store.put(big(64), { scope }))
		if (stored._tag !== "File") throw new Error("expected file")
		const path = join(dir, stored.ref.slice(0, 2), stored.ref.slice(2, 4), `${stored.ref}.bin`)
		const bytes = await readFile(path)
		bytes[bytes.length - 1]! ^= 0xff
		await writeFile(path, bytes)
		const tampered = await Effect.runPromise(Effect.exit(store.get(stored, { scope })))
		expect(JSON.stringify(tampered)).toContain("PayloadIntegrityError")

		const inline = await Effect.runPromise(
			makePayloadStore({ keys: await importPayloadKeys([k1]), directory: dir, minFreeBytes: 0 }).put(big(8), { scope }),
		)
		expect(JSON.stringify(await Effect.runPromise(Effect.exit(store.get(inline, { scope: "src-2:msg_1" }))))).toContain(
			"PayloadIntegrityError",
		)
		const otherKeys = makePayloadStore({ keys: await importPayloadKeys([k2]), directory: dir, minFreeBytes: 0 })
		expect(JSON.stringify(await Effect.runPromise(Effect.exit(otherKeys.get(inline, { scope }))))).toContain("PayloadIntegrityError")
		expect(JSON.stringify(await Effect.runPromise(Effect.exit(store.get({ _tag: "File", ref: "../../etc/passwd" }, { scope }))))).toContain(
			"PayloadIntegrityError",
		)
	})

	test("key rotation: new writes use the current key, old payloads stay readable", async () => {
		const dir = await tempDir()
		const before = makePayloadStore({ keys: await importPayloadKeys([k1]), directory: dir, minFreeBytes: 0 })
		const old = await Effect.runPromise(before.put(big(10), { scope }))
		const after = makePayloadStore({ keys: await importPayloadKeys([k2, k1]), directory: dir, minFreeBytes: 0 })
		expect(await Effect.runPromise(after.get(old, { scope }))).toEqual(big(10))
		const fresh = await Effect.runPromise(after.put(big(10), { scope }))
		if (fresh._tag === "Inline") expect(new TextDecoder().decode(fresh.ciphertext.subarray(2, 4))).toBe("k2")
	})

	test("a failed write surfaces as StorageUnavailable (the event must not be acknowledged)", async () => {
		const store = makePayloadStore({
			keys: await importPayloadKeys([k1]),
			directory: await tempDir(),
			inlineMaxBytes: 16,
			minFreeBytes: 0,
			writeFile: async () => {
				throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
			},
		})
		const exit = await Effect.runPromise(Effect.exit(store.put(big(64), { scope })))
		expect(Exit.isFailure(exit)).toBe(true)
		expect(JSON.stringify(exit)).toContain("StorageUnavailable")
		const budget = makePayloadStore({
			keys: await importPayloadKeys([k1]),
			directory: await tempDir(),
			inlineMaxBytes: 16,
			minFreeBytes: Number.MAX_SAFE_INTEGER,
		})
		expect(JSON.stringify(await Effect.runPromise(Effect.exit(budget.put(big(64), { scope }))))).toContain("StorageUnavailable")
	})

	test("restart: a new store instance reads references written by the previous one", async () => {
		const dir = await tempDir()
		const stored = await Effect.runPromise(
			makePayloadStore({ keys: await importPayloadKeys([k1]), directory: dir, inlineMaxBytes: 16, minFreeBytes: 0 }).put(big(100), {
				scope,
			}),
		)
		const restarted = makePayloadStore({ keys: await importPayloadKeys([k1]), directory: dir, inlineMaxBytes: 16, minFreeBytes: 0 })
		expect(await Effect.runPromise(restarted.get(stored, { scope }))).toEqual(big(100))
	})

	test("malformed key configuration is rejected", async () => {
		await expect(importPayloadKeys([])).rejects.toThrow()
		await expect(importPayloadKeys(["k1:short"])).rejects.toThrow()
		await expect(importPayloadKeys(["no-separator"])).rejects.toThrow()
	})
})

describe("orphan cleanup", () => {
	test("deletes only old, unreferenced files; recent or referenced files are kept", async () => {
		const dir = await tempDir()
		const store = makePayloadStore({ keys: await importPayloadKeys([k1]), directory: dir, inlineMaxBytes: 16, minFreeBytes: 0 })
		const refs: string[] = []
		for (let i = 0; i < 3; i++) {
			const stored = await Effect.runPromise(store.put(big(64 + i), { scope }))
			if (stored._tag === "File") refs.push(stored.ref)
		}
		const [referenced, orphan, recent] = refs as [string, string, string]
		const old = new Date(Date.now() - 2 * 3600_000)
		for (const ref of [referenced, orphan]) await utimes(join(dir, ref.slice(0, 2), ref.slice(2, 4), `${ref}.bin`), old, old)
		const result = await cleanupOrphanPayloads({
			directory: dir,
			graceMs: 3600_000,
			now: new Date(),
			isReferenced: async (ref) => ref === referenced,
		})
		expect(result).toEqual({ deleted: 1, kept: 2 })
		expect(await Effect.runPromise(store.get({ _tag: "File", ref: referenced }, { scope }))).toEqual(big(64))
		expect(await Effect.runPromise(store.get({ _tag: "File", ref: recent }, { scope }))).toEqual(big(66))
		expect(JSON.stringify(await Effect.runPromise(Effect.exit(store.get({ _tag: "File", ref: orphan }, { scope }))))).toContain(
			"StorageUnavailable",
		)
	})
})
