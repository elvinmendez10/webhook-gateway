/**
 * WG-020 queue contract suite. The same code runs against any Redis:
 *   REDIS_URL=redis://127.0.0.1:6379 bun test            (OrbStack, default)
 *   REDIS_URL=rediss://default:<token>@<db>.upstash.io:6379 bun test   (isolated Upstash DB)
 * Every test uses its own random key prefix and deletes it afterwards.
 */
import { RedisClient } from "bun"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { Duration, Effect, Exit, ManagedRuntime, Option } from "effect"
import * as PersistedQueue from "effect/persistence/PersistedQueue"
import { dispatchId, makeWorkQueue, queueLayer, type StoreOptions, type WorkItem } from "../../src/index.ts"

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379"
const target = REDIS_URL.includes("upstash.io") ? "upstash" : "local"

let raw: RedisClient
const prefixes: string[] = []
const runtimes: Array<ManagedRuntime.ManagedRuntime<unknown, unknown>> = []

const newPrefix = () => {
	const prefix = `wg020:test:${crypto.randomUUID()}:`
	prefixes.push(prefix)
	return prefix
}

const fast = (prefix: string, overrides: Partial<StoreOptions> = {}): StoreOptions => ({
	prefix,
	pollInterval: "50 millis",
	lockRefreshInterval: "300 millis",
	lockExpiration: "1 second",
	...overrides,
})

const runtime = (store: StoreOptions) => {
	const rt = ManagedRuntime.make(queueLayer(REDIS_URL, store))
	runtimes.push(rt as ManagedRuntime.ManagedRuntime<unknown, unknown>)
	return rt
}

/** Deterministic UUID per test label (work ids are validated UUIDs). */
const uuidFor = (label: string) => `00000000-0000-4000-8000-${BigInt(Bun.hash(label)).toString(16).padStart(12, "0").slice(-12)}`
const item = (label: string, dispatchVersion = 1) => ({ workId: uuidFor(label), dispatchVersion }) as WorkItem
const qid = (label: string, dispatchVersion = 1) => `${uuidFor(label)}:${dispatchVersion}`

const keysOf = async (prefix: string) => {
	const keys: string[] = []
	let cursor = "0"
	do {
		const [next, batch] = (await raw.send("SCAN", [cursor, "MATCH", `${prefix}*`, "COUNT", "500"])) as [string, string[]]
		cursor = next
		keys.push(...batch)
	} while (cursor !== "0")
	return keys
}

beforeAll(() => {
	raw = new RedisClient(REDIS_URL, REDIS_URL.startsWith("rediss://") ? { tls: true } : {})
})

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((rt) => rt.dispose()))
	for (const prefix of prefixes.splice(0)) {
		const keys = await keysOf(prefix)
		if (keys.length > 0) await raw.send("DEL", keys)
	}
})

afterAll(() => raw.close())

describe(`PersistedQueue contract (${target})`, () => {
	test("offer → take → complete; completed id is retained for dedupe", async () => {
		const prefix = newPrefix()
		const rt = runtime(fast(prefix))
		const value = item("w-1")

		const id = await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.offer(value, { id: dispatchId(value) })))
		expect(id).toBe(qid("w-1", 1))

		const seen = await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.take((v, meta) => Effect.succeed({ v, meta }))))
		expect(seen.v).toEqual(value)
		expect(seen.meta).toEqual({ id: qid("w-1", 1), attempts: 1 })

		expect(await raw.send("HLEN", [`${prefix}work:pending`])).toBe(0)
		const score = Number(await raw.send("ZSCORE", [`${prefix}work:ids`, qid("w-1", 1)]))
		expect(score).toBeLessThan(1e15) // completion timestamp, not the in-flight sentinel
	})

	test("failed handler is retried with attempts counted from 1", async () => {
		const prefix = newPrefix()
		const rt = runtime(fast(prefix))
		await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.offer(item("w-retry"), { id: qid("w-retry", 1) })))

		const first = await rt.runPromise(
			Effect.exit(Effect.flatMap(makeWorkQueue(), (q) => q.take((_, meta) => Effect.fail(`boom on ${meta.attempts}`)))),
		)
		expect(Exit.isFailure(first)).toBe(true)

		const second = await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.take((_, meta) => Effect.succeed(meta.attempts))))
		expect(second).toBe(2)
	})

	test("exhausted attempts move the element to the dead-letter list and stop delivery", async () => {
		const prefix = newPrefix()
		const rt = runtime(fast(prefix))
		const queue = makeWorkQueue({ maxAttempts: 2 })
		await rt.runPromise(Effect.flatMap(queue, (q) => q.offer(item("w-dead"), { id: qid("w-dead", 1) })))

		for (let attempt = 1; attempt <= 2; attempt++) {
			const exit = await rt.runPromise(Effect.exit(Effect.flatMap(queue, (q) => q.take(() => Effect.fail("permanent")))))
			expect(Exit.isFailure(exit)).toBe(true)
		}

		const after = await rt.runPromise(
			Effect.flatMap(queue, (q) =>
				Effect.timeoutOption(
					q.take(() => Effect.succeed("unexpected")),
					"1 second",
				),
			),
		)
		expect(Option.isNone(after)).toBe(true)

		const failed = (await raw.send("LRANGE", [`${prefix}work:failed`, "0", "-1"])) as string[]
		expect(failed).toHaveLength(1)
		const record = JSON.parse(failed[0]!)
		expect(record).toMatchObject({ id: qid("w-dead", 1), attempts: 2 })
		// Finding: Cause.pretty(cause) is persisted in Redis, so handler errors must never carry payload data.
		expect(record.lastFailure).toContain("permanent")
	})

	test("repeated ids are deduplicated before and after completion (untilRemoved)", async () => {
		const prefix = newPrefix()
		const rt = runtime(fast(prefix))
		const processed: string[] = []
		const queue = makeWorkQueue()
		const value = item("w-dup")

		await rt.runPromise(
			Effect.flatMap(queue, (q) => Effect.all([q.offer(value, { id: dispatchId(value) }), q.offer(value, { id: dispatchId(value) })])),
		)
		const takeOnce = Effect.flatMap(queue, (q) =>
			Effect.timeoutOption(
				q.take((v, meta) => Effect.sync(() => processed.push(`${v.workId}#${meta.attempts}`))),
				"700 millis",
			),
		)
		await rt.runPromise(takeOnce)
		await rt.runPromise(takeOnce)
		expect(processed).toEqual([`${uuidFor("w-dup")}#1`])

		// Re-offer after completion: still ignored while the completed id is retained.
		await rt.runPromise(Effect.flatMap(queue, (q) => q.offer(value, { id: dispatchId(value) })))
		await rt.runPromise(takeOnce)
		expect(processed).toEqual([`${uuidFor("w-dup")}#1`])

		// A new dispatchVersion is a new logical dispatch and is delivered.
		const v2 = item("w-dup", 2)
		await rt.runPromise(Effect.flatMap(queue, (q) => q.offer(v2, { id: dispatchId(v2) })))
		await rt.runPromise(takeOnce)
		expect(processed).toEqual([`${uuidFor("w-dup")}#1`, `${uuidFor("w-dup")}#1`])
	})

	test("cleanup releases completed ids so they can be offered again", async () => {
		const prefix = newPrefix()
		const rt = runtime(fast(prefix))
		const queue = makeWorkQueue()
		const value = item("w-clean")
		await rt.runPromise(Effect.flatMap(queue, (q) => q.offer(value, { id: dispatchId(value) })))
		await rt.runPromise(Effect.flatMap(queue, (q) => q.take(() => Effect.void)))
		await Bun.sleep(20)

		await rt.runPromise(
			Effect.gen(function* () {
				const store = yield* PersistedQueue.PersistedQueueStore
				yield* store.cleanup({ timeToLive: Duration.zero, failedTimeToLive: Duration.zero })
			}),
		)
		expect(await raw.send("ZSCORE", [`${prefix}work:ids`, qid("w-clean", 1)])).toBeNull()

		await rt.runPromise(Effect.flatMap(queue, (q) => q.offer(value, { id: dispatchId(value) })))
		const again = await rt.runPromise(
			Effect.flatMap(queue, (q) =>
				Effect.timeoutOption(
					q.take((_, meta) => Effect.succeed(meta.attempts)),
					"2 seconds",
				),
			),
		)
		expect(again).toEqual(Option.some(1))
	})

	test("delayed offers are not delivered early", async () => {
		const prefix = newPrefix()
		const rt = runtime(fast(prefix))
		const queue = makeWorkQueue()
		const offeredAt = Date.now()
		await rt.runPromise(Effect.flatMap(queue, (q) => q.offer(item("w-delay"), { id: qid("w-delay", 1), delay: "1 second" })))

		const early = await rt.runPromise(
			Effect.flatMap(queue, (q) =>
				Effect.timeoutOption(
					q.take(() => Effect.succeed("early")),
					"500 millis",
				),
			),
		)
		expect(Option.isNone(early)).toBe(true)

		await rt.runPromise(Effect.flatMap(queue, (q) => q.take(() => Effect.void)))
		expect(Date.now() - offeredAt).toBeGreaterThanOrEqual(1000)
	})

	test("same-process offer wakes a waiting taker immediately, even with a long pollInterval", async () => {
		const prefix = newPrefix()
		const rt = runtime(fast(prefix, { pollInterval: "10 seconds" }))
		const queue = makeWorkQueue()
		// Start waiting first so the poller is idle in its 10s sleep.
		const waiting = rt.runPromise(Effect.flatMap(queue, (q) => q.take(() => Effect.sync(() => Date.now()))))
		await Bun.sleep(300)
		const offeredAt = Date.now()
		await rt.runPromise(Effect.flatMap(queue, (q) => q.offer(item("w-nudge"), { id: qid("w-nudge", 1) })))
		const latency = (await waiting) - offeredAt
		console.log(`[${target}] same-process pickup latency with pollInterval 10s: ${latency}ms`)
		expect(latency).toBeLessThan(1000)
	})

	test("cross-process offer waits for the poll interval", async () => {
		const prefix = newPrefix()
		const consumer = runtime(fast(prefix, { pollInterval: "2 seconds" }))
		const producer = runtime(fast(prefix)) // separate store instance = separate process
		const queue = makeWorkQueue()
		const waiting = consumer.runPromise(Effect.flatMap(queue, (q) => q.take(() => Effect.sync(() => Date.now()))))
		await Bun.sleep(300)
		const offeredAt = Date.now()
		await producer.runPromise(Effect.flatMap(queue, (q) => q.offer(item("w-poll"), { id: qid("w-poll", 1) })))
		const latency = (await waiting) - offeredAt
		console.log(`[${target}] cross-process pickup latency with pollInterval 2s: ${latency}ms`)
		expect(latency).toBeLessThan(2500)
	})

	test("two competing workers process every element exactly once (no crashes)", async () => {
		const prefix = newPrefix()
		const store = fast(prefix)
		const workers = { a: runtime(store), b: runtime(store) } // separate clients, stores and lock refreshers
		const total = 40
		const processed: Array<{ worker: string; id: string; attempts: number }> = []

		await workers.a.runPromise(
			Effect.flatMap(makeWorkQueue(), (q) =>
				Effect.forEach(
					[...Array.from({ length: total }, (_, i) => item(`w-${i}`)), item("STOP", 1), item("STOP", 2)],
					(v) => q.offer(v, { id: dispatchId(v) }),
					{ discard: true },
				),
			),
		)

		const loop = (worker: string) =>
			Effect.gen(function* () {
				const q = yield* makeWorkQueue()
				let stop = false
				// `stop` is set inside the take handler below.
				// oxlint-disable-next-line no-unmodified-loop-condition
				while (!stop) {
					yield* q.take((v, meta) =>
						Effect.gen(function* () {
							if (v.workId === uuidFor("STOP")) {
								stop = true
								return
							}
							processed.push({ worker, id: meta.id, attempts: meta.attempts })
							yield* Effect.sleep("10 millis")
						}),
					)
				}
			})

		await Promise.all([workers.a.runPromise(loop("a")), workers.b.runPromise(loop("b"))])

		const ids = processed.map((p) => p.id)
		expect(new Set(ids).size).toBe(total)
		expect(ids).toHaveLength(total)
		expect(processed.every((p) => p.attempts === 1)).toBe(true)
		const byWorker = { a: processed.filter((p) => p.worker === "a").length, b: processed.filter((p) => p.worker === "b").length }
		console.log(`[${target}] competing workers distribution`, byWorker)
		expect(byWorker.a).toBeGreaterThan(0)
		expect(byWorker.b).toBeGreaterThan(0)
	})

	test("lock refresh keeps a slow handler's claim; a competing worker does not steal it", async () => {
		const prefix = newPrefix()
		const store = fast(prefix) // lockExpiration 1s, refresh every 300ms
		const slow = runtime(store)
		const other = runtime(store)
		const queue = makeWorkQueue()
		await slow.runPromise(Effect.flatMap(queue, (q) => q.offer(item("w-slow"), { id: qid("w-slow", 1) })))

		const slowRun = slow.runPromise(Effect.flatMap(queue, (q) => q.take((_, meta) => Effect.as(Effect.sleep("3 seconds"), meta.attempts))))
		await Bun.sleep(200)
		const stolen = await other.runPromise(
			Effect.flatMap(queue, (q) =>
				Effect.timeoutOption(
					q.take(() => Effect.succeed("stolen")),
					"2500 millis",
				),
			),
		)
		expect(Option.isNone(stolen)).toBe(true)
		expect(await slowRun).toBe(1)
	})

	test("SIGKILLed worker mid-handler: lock expires and another worker recovers the element", async () => {
		const prefix = newPrefix()
		const rt = runtime(fast(prefix))
		await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.offer(item("w-crash"), { id: qid("w-crash", 1) })))

		const child = Bun.spawn(["bun", "run", `${import.meta.dir}/crash-worker.ts`], {
			env: { ...process.env, REDIS_URL, QUEUE_PREFIX: prefix },
			stdout: "pipe",
			stderr: "inherit",
		})
		const reader = child.stdout.getReader()
		let out = ""
		while (!out.includes("TAKEN")) {
			const { value, done } = await reader.read()
			if (done) throw new Error(`crash worker exited before taking: ${out}`)
			out += new TextDecoder().decode(value)
		}
		expect(out).toContain(`TAKEN ${qid("w-crash")} 1 ${uuidFor("w-crash")}`)
		child.kill("SIGKILL")
		await child.exited
		const killedAt = Date.now()

		const recovered = await rt.runPromise(
			Effect.flatMap(makeWorkQueue(), (q) =>
				Effect.timeoutOption(
					q.take((_, meta) => Effect.succeed(meta)),
					"10 seconds",
				),
			),
		)
		const recoveryMs = Date.now() - killedAt
		console.log(`[${target}] recovered after SIGKILL in ${recoveryMs}ms (lockExpiration 1s, refresh 300ms)`)
		// The crash consumed an attempt, as documented: the recovered claim is attempt 2.
		expect(recovered).toEqual(Option.some({ id: qid("w-crash", 1), attempts: 2 }))
	})
})
