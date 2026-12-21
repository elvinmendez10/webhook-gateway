/**
 * WG-020 spike: the only place that constructs Effect PersistedQueue + Redis.
 * In the real gateway this becomes packages/queue (WG-021 QueuePort adapter).
 *
 * Pinned: effect 4.2.1, @effect/platform-bun 4.2.1 (Bun's built-in RedisClient), Bun 1.4.5.
 */
import * as BunRedis from "@effect/platform-bun/BunRedis"
import { Duration, Layer, Schedule, Schema } from "effect"
import * as PersistedQueue from "effect/persistence/PersistedQueue"

/** Queue payload from the spec: identifiers only, never provider payloads (invariant 10). */
export const WorkItem = Schema.Struct({
	workId: Schema.String,
	dispatchVersion: Schema.Number,
})
export type WorkItem = typeof WorkItem.Type

export interface StoreOptions {
	/** Key namespace. Production and development must never share one. */
	readonly prefix: string
	readonly pollInterval?: Duration.Input
	readonly lockRefreshInterval?: Duration.Input
	readonly lockExpiration?: Duration.Input
}

/** redis://127.0.0.1:6379 locally, rediss://…upstash.io:6379 (TLS, cert-validated) in production. */
export const redisLayer = (url: string) =>
	// Bun's RedisClient validates certificates by default; `tls: true` makes TLS explicit for rediss://.
	BunRedis.layer(url.startsWith("rediss://") ? { url, tls: true } : { url })

/**
 * PersistedQueueFactory backed by the Redis store, over one Redis connection pool.
 * The store is also exposed so operators/tests can run `cleanup` (completed-id and dead-letter retention).
 */
export const queueLayer = (url: string, store: StoreOptions) =>
	PersistedQueue.layer.pipe(
		Layer.provideMerge(PersistedQueue.layerStoreRedis(store)),
		Layer.provide(redisLayer(url)),
	)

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

/** Stable logical identity for a dispatch: dedupe key for repeated offers of the same work. */
export const dispatchId = (item: WorkItem) => `${item.workId}:${item.dispatchVersion}`
