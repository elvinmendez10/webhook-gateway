/**
 * Child process for the crash-recovery test: claims one element, reports it on stdout,
 * then hangs inside the handler so the parent can SIGKILL it while it holds the lock.
 */
import { Duration, Effect } from "effect"
import { makeWorkQueue, queueLayer } from "../../src/index.ts"

const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6379"
const prefix = process.env.QUEUE_PREFIX
if (!prefix) throw new Error("QUEUE_PREFIX is required")

const program = Effect.gen(function* () {
	const queue = yield* makeWorkQueue()
	yield* queue.take((item, meta) =>
		Effect.sync(() => console.log(`TAKEN ${meta.id} ${meta.attempts} ${item.workId}`)).pipe(Effect.andThen(Effect.never)),
	)
})

await Effect.runPromise(
	program.pipe(
		Effect.provide(
			queueLayer(url, {
				prefix,
				pollInterval: "50 millis",
				lockRefreshInterval: Duration.millis(Number(process.env.LOCK_REFRESH_MS ?? 300)),
				lockExpiration: Duration.millis(Number(process.env.LOCK_EXPIRATION_MS ?? 1000)),
			}),
		),
	),
)
