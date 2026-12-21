/** Unit tests without Redis, using the in-memory PersistedQueue store. Redis behavior is in test/integration. */
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { dispatchId, makeWorkQueue, memoryQueueLayer } from "../../src/index.ts"

const item = { workId: "0195f4a2-7c1b-7d3e-9a10-4b2c8d6e1f00", dispatchVersion: 1 } as const

describe("work queue (memory store)", () => {
	test("offers and takes schema-validated work items by dispatch id", async () => {
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const queue = yield* makeWorkQueue()
				const id = yield* queue.offer(item as never, { id: dispatchId(item as never) })
				const taken = yield* queue.take((value, meta) => Effect.succeed({ value, meta }))
				return { id, taken }
			}).pipe(Effect.provide(memoryQueueLayer)),
		)
		expect(result.id).toBe("0195f4a2-7c1b-7d3e-9a10-4b2c8d6e1f00:1")
		expect(result.taken as unknown).toEqual({ value: item, meta: { id: result.id, attempts: 1 } })
	})

	test("rejects work items that are not identifiers-only (invalid workId)", async () => {
		const exit = await Effect.runPromise(
			Effect.exit(
				Effect.gen(function* () {
					const queue = yield* makeWorkQueue()
					return yield* queue.offer({ workId: "raw payload goes here", dispatchVersion: 1 } as never)
				}).pipe(Effect.provide(memoryQueueLayer)),
			),
		)
		expect(Exit.isFailure(exit)).toBe(true)
	})
})
