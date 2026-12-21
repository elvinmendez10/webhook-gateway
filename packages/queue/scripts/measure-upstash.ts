/**
 * Idle cost on Upstash, using the server's `total_commands_processed` counter
 * (Upstash does not expose INFO commandstats / CONFIG RESETSTAT).
 * Usage: REDIS_URL='rediss://…upstash.io:6379' bun run scripts/measure-upstash.ts [idleSeconds=60]
 * Never prints the connection URL.
 */
import { RedisClient } from "bun"
import { Duration, Effect, Fiber, ManagedRuntime } from "effect"
import { makeWorkQueue, queueLayer } from "../src/index.ts"

const url = process.env.REDIS_URL
if (!url?.startsWith("rediss://")) throw new Error("REDIS_URL must be an Upstash rediss:// URL")
const seconds = Number(process.argv[2] ?? 60)
const raw = new RedisClient(url, { tls: true })
const processed = async () => Number(/total_commands_processed:(\d+)/.exec(String(await raw.send("INFO", ["stats"])))?.[1])

for (const [interval, label] of [
	[Duration.seconds(1), "1s (default)"],
	[Duration.seconds(5), "5s"],
] as const) {
	const prefix = `wg020:idle:${crypto.randomUUID()}:`
	const rt = ManagedRuntime.make(queueLayer(url, { prefix, pollInterval: interval }))
	await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.offer({ workId: crypto.randomUUID() as never, dispatchVersion: 1 })))
	await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.take(() => Effect.void)))
	const waiter = rt.runFork(Effect.flatMap(makeWorkQueue(), (q) => q.take(() => Effect.void)))
	await Bun.sleep(1000)
	const before = await processed()
	await Bun.sleep(seconds * 1000)
	const after = await processed()
	await rt.runPromise(Fiber.interrupt(waiter))
	await rt.dispose()
	const perSecond = (after - before - 1) / seconds // minus our own INFO call
	const perMonth = perSecond * 86_400 * 30
	console.log(
		`pollInterval ${label}: ${perSecond.toFixed(2)} processed cmds/s → ${(perMonth / 1e6).toFixed(2)}M per 30d → ≈ $${((perMonth / 1e5) * 0.2).toFixed(2)}/month at $0.20 per 100K`,
	)
}

let cursor = "0"
const keys: string[] = []
do {
	const [next, batch] = (await raw.send("SCAN", [cursor, "MATCH", "wg020:*", "COUNT", "500"])) as [string, string[]]
	cursor = next
	keys.push(...batch)
} while (cursor !== "0")
if (keys.length) await raw.send("DEL", keys)
console.log("cleanup keys:", keys.length, "| DBSIZE:", await raw.send("DBSIZE", []))
raw.close()
