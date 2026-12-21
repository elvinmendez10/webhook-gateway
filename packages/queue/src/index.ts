/**
 * Effect PersistedQueue adapter (WG-020/021). The only place that constructs the queue and its Redis store.
 * Proven on local Redis 7.4 and Upstash (native TLS): docs/spikes/wg-020-persisted-queue-findings.md
 *
 * Pinned: effect 4.2.1, @effect/platform-bun 4.2.1 (Bun's built-in RedisClient), Bun 1.4.5.
 * PostgreSQL stays authoritative; Redis can be empty or rebuilt (recovery sweep, WG-023).
 */
import * as BunRedis from "@effect/platform-bun/BunRedis"
import { Duration, Layer, Schedule } from "effect"
import * as PersistedQueue from "effect/persistence/PersistedQueue"
import { WorkItem } from "@webhook-gateway/contracts"

export { dispatchId, WorkItem } from "@webhook-gateway/contracts"

export interface StoreOptions {
	/** Key namespace. Production and development must never share one (enforced by @webhook-gateway/config). */
	readonly prefix: string
	readonly pollInterval?: Duration.Input
	readonly lockRefreshInterval?: Duration.Input
	readonly lockExpiration?: Duration.Input
}

/** redis://127.0.0.1:6379 locally, rediss://…upstash.io:6379 (TLS, certificate-validated) in production. */
export const redisLayer = (url: string) =>
	// Bun's RedisClient validates certificates by default; `tls: true` makes TLS explicit for rediss://.
	BunRedis.layer(url.startsWith("rediss://") ? { url, tls: true } : { url })

/**
 * PersistedQueueFactory backed by the Redis store, over one Redis connection pool.
 * The store is also exposed so the cleanup job can run (completed-id and dead-letter retention).
 */
export const queueLayer = (url: string, store: StoreOptions) =>
	PersistedQueue.layer.pipe(Layer.provideMerge(PersistedQueue.layerStoreRedis(store)), Layer.provide(redisLayer(url)))

/** Process-local, volatile store for unit tests only. */
export const memoryQueueLayer = PersistedQueue.layer.pipe(Layer.provideMerge(PersistedQueue.layerStoreMemory))

export interface WorkQueueOptions {
	readonly name?: string
	readonly maxAttempts?: number
	readonly retryDelay?: Duration.Input
}

export const makeWorkQueue = (options: WorkQueueOptions = {}) =>
	PersistedQueue.make({
		name: options.name ?? "work",
		schema: WorkItem,
		maxAttempts: options.maxAttempts ?? 3,
		retrySchedule: Schedule.spaced(options.retryDelay ?? Duration.millis(100)),
	})
