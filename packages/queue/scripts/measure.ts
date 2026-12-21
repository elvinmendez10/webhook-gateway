/**
 * WG-020 measurements against LOCAL Redis only (uses CONFIG RESETSTAT / INFO commandstats):
 *   1. Command inventory of the full contract suite (which Redis commands the store really sends).
 *   2. Idle cost: Redis commands per worker per queue while waiting on an empty queue,
 *      for several pollInterval values, projected to a 30-day month.
 * Usage: bun run scripts/measure.ts [idleSeconds=30]
 */
import { RedisClient } from "bun"
import { Duration, Effect, Fiber, ManagedRuntime } from "effect"
import { makeWorkQueue, queueLayer } from "../src/index.ts"

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379"
if (REDIS_URL.includes("upstash.io")) throw new Error("measure.ts needs CONFIG/INFO and is meant for local Redis")
const idleSeconds = Number(process.argv[2] ?? 30)
const raw = new RedisClient(REDIS_URL)

const commandStats = async () => {
	const info = (await raw.send("INFO", ["commandstats"])) as string
	const stats: Record<string, number> = {}
	for (const line of info.split("\n")) {
		const match = /^cmdstat_([^:]+):calls=(\d+)/.exec(line.trim())
		if (match) stats[match[1]!] = Number(match[2])
	}
	// Exclude the measuring connection's own calls and the compose healthcheck (`redis-cli ping` every 2s).
	delete stats.info
	delete stats["config|resetstat"]
	delete stats.ping
	return stats
}

const reset = () => raw.send("CONFIG", ["RESETSTAT"])

// ---- 1. Command inventory of the contract suite --------------------------------------------
await reset()
const suite = Bun.spawnSync(["bun", "test", "test/integration", "--timeout", "90000"], { cwd: `${import.meta.dir}/..`, env: process.env })
if (suite.exitCode !== 0) throw new Error(`contract suite failed:\n${suite.stderr.toString()}`)
const inventory = await commandStats()
console.log("\n## Command inventory (contract suite, local Redis 7.4)")
console.log("Top-level commands from the client: evalsha, script|load, rpush, zadd, scan + test-harness commands.")
console.log("Commands executed inside Lua scripts are counted by Redis too:\n")
console.table(
	Object.entries(inventory)
		.toSorted((a, b) => b[1] - a[1])
		.map(([command, calls]) => ({ command, calls })),
)

// ---- 2. Idle polling cost -----------------------------------------------------------------
const scriptInnerCommands = new Set([
	"zrangebyscore",
	"lrange",
	"hgetall",
	"hget",
	"exists",
	"set",
	"zadd",
	"zrem",
	"rpush",
	"ltrim",
	"hset",
	"hincrby",
	"hdel",
	"del",
	"zscore",
	"lindex",
	"lpop",
])

const measureIdle = async (pollInterval: Duration.Input, label: string) => {
	const prefix = `wg020:measure:${crypto.randomUUID()}:`
	const rt = ManagedRuntime.make(queueLayer(REDIS_URL, { prefix, pollInterval }))
	// Warm up: load scripts and create the queue, then reset the counters.
	await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.offer({ workId: crypto.randomUUID() as never, dispatchVersion: 1 })))
	await rt.runPromise(Effect.flatMap(makeWorkQueue(), (q) => q.take(() => Effect.void)))
	const waiter = rt.runFork(Effect.flatMap(makeWorkQueue(), (q) => q.take(() => Effect.void)))
	await Bun.sleep(500)
	await reset()
	await Bun.sleep(idleSeconds * 1000)
	const stats = await commandStats()
	await rt.runPromise(Fiber.interrupt(waiter))
	await rt.dispose()
	const keys = (await raw.send("KEYS", [`${prefix}*`])) as string[]
	if (keys.length) await raw.send("DEL", keys)

	const network = Object.entries(stats)
		.filter(([c]) => !scriptInnerCommands.has(c))
		.reduce((sum, [, n]) => sum + n, 0)
	const perSecond = network / idleSeconds
	const perMonth = perSecond * 60 * 60 * 24 * 30
	return {
		pollInterval: label,
		"network cmds/s": Number(perSecond.toFixed(2)),
		"network cmds/30d": Math.round(perMonth),
		"evalsha/s": Number(((stats.evalsha ?? 0) / idleSeconds).toFixed(2)),
		"inner script cmds/s": Number(
			(
				Object.entries(stats)
					.filter(([c]) => scriptInnerCommands.has(c))
					.reduce((s, [, n]) => s + n, 0) / idleSeconds
			).toFixed(2),
		),
	}
}

console.log(`\n## Idle cost: 1 worker, 1 queue, waiting on an empty queue for ${idleSeconds}s each`)
const rows = []
for (const [interval, label] of [
	[Duration.seconds(1), "1s (default)"],
	[Duration.seconds(5), "5s"],
	[Duration.seconds(15), "15s"],
] as const) {
	rows.push(await measureIdle(interval, label))
}
console.table(rows)
raw.close()
