/**
 * WG-021..025 worker composition (WG-024: queue ownership and clean shutdown).
 *
 *   relay loop ──offer {workId, dispatchVersion}──► Redis "route" / "deliver" queues ──► consumers
 *   recovery loop: expired leases → uncertain attempts; backlog stats and stalled-work alerts
 *
 * - Every loop runs in its own supervised fiber: failures are logged and retried with backoff, so one
 *   failing loop never silently stops the others.
 * - Handlers commit their domain outcome in PostgreSQL, THEN the queue element is acknowledged. The queue
 *   library's own retries only cover infrastructure failures (DB down); HTTP retries live in PostgreSQL.
 * - Handlers are uninterruptible once started (bounded by the HTTP timeout, which is shorter than the
 *   lease), so shutdown waits for in-flight work instead of abandoning it; idle takes stop immediately.
 * - All offers come from the relay in this process, so the queue store wakes its poller immediately; the
 *   poll interval only matters for other replicas and can stay long (cheap on Upstash, WG-020).
 */
import { Duration, Effect, Fiber, Redacted } from "effect"
import { dispatchId } from "@webhook-gateway/contracts"
import {
	type DeliveryRequest,
	decide,
	fromTransport,
	type PayloadStore,
	type ProviderRegistry,
	type TokenIssuer,
	type TransportConfigError,
	type TransportResult,
} from "@webhook-gateway/core"
import {
	claimDelivery,
	claimOutboxForRelay,
	type Db,
	markPublished,
	recordDeliveryOutcome,
	recoverExpiredLeases,
	releaseRelay,
	routeEvent,
	workStats,
} from "@webhook-gateway/db"
import { makeWorkQueue } from "@webhook-gateway/queue"
import { signDelivery } from "@webhook-gateway/security"

export type LogSink = (line: string) => void

export interface WorkerDeps {
	readonly db: Db
	readonly payloads: PayloadStore["Service"]
	readonly registry: ProviderRegistry["Service"]
	readonly issuer: TokenIssuer
	/** Active signing secrets for a subscription secret ref (current first). */
	readonly signingSecrets: (secretRef: string) => Effect.Effect<ReadonlyArray<Redacted.Redacted<string>>, unknown>
	readonly send: (request: DeliveryRequest) => Effect.Effect<TransportResult, TransportConfigError>
	readonly log: LogSink
	readonly onRelaySuccess?: () => void
	readonly now?: () => Date
	readonly random?: () => number
}

export interface WorkerOptions {
	readonly relay: { readonly pollMs: number; readonly batch: number; readonly leaseMs: number; readonly redispatchAfterMs: number }
	readonly routing: { readonly concurrency: number; readonly maxPendingMs?: number; readonly retryDelayMs?: number }
	readonly delivery: {
		readonly concurrency: number
		readonly leaseMs: number
		readonly maxAttempts: number
		readonly pausedRecheckMs?: number
		/** WG-028: recheck delay when a destination is at its concurrency cap or probing (half-open). */
		readonly busyRecheckMs?: number
	}
	readonly recovery: { readonly intervalMs: number; readonly stalledAfterMs: number }
}

const supervised = (name: string, log: LogSink, step: Effect.Effect<unknown, unknown>, pause: Effect.Effect<void>) =>
	step.pipe(
		Effect.catchCause((cause) =>
			Effect.sync(() =>
				log(JSON.stringify({ level: "error", msg: "worker loop error", loop: name, cause: String(cause).split("\n")[0] })),
			).pipe(Effect.andThen(Effect.sleep(Duration.seconds(1)))),
		),
		Effect.andThen(pause),
		Effect.forever,
	)

export const deliverOnce = (deps: WorkerDeps, options: WorkerOptions, workId: string) =>
	Effect.gen(function* () {
		const now = deps.now ?? (() => new Date())
		const claim = yield* claimDelivery(deps.db, {
			workId,
			now: now(),
			leaseMs: options.delivery.leaseMs,
			...(options.delivery.pausedRecheckMs !== undefined ? { pausedRecheckMs: options.delivery.pausedRecheckMs } : {}),
			...(options.delivery.busyRecheckMs !== undefined ? { busyRecheckMs: options.delivery.busyRecheckMs } : {}),
			...(deps.random ? { random: deps.random } : {}),
		})
		if (claim._tag !== "Claimed") return claim._tag
		const secrets = yield* deps.signingSecrets(claim.secretRef).pipe(Effect.option)
		const body =
			claim.bodyRef === null
				? claim.body
				: yield* deps.payloads.get({ _tag: "File", ref: claim.bodyRef }, { scope: claim.bodyScope }).pipe(
						Effect.map((bytes) => new TextDecoder().decode(bytes)),
						Effect.orElseSucceed(() => null),
					)
		let result: TransportResult
		if (body === null || secrets._tag === "None" || secrets.value.length === 0) {
			deps.log(
				JSON.stringify({
					level: "error",
					msg: body === null ? "delivery payload unavailable" : "signing secret unavailable",
					deliveryId: claim.deliveryId,
				}),
			)
			result = { _tag: "LocalError", reason: body === null ? "payload_unavailable" : "secret_unavailable", durationMs: 0 }
		} else {
			const signedHeaders = signDelivery({
				deliveryId: claim.deliveryId,
				body,
				secrets: secrets.value.slice(0, 2).map((s) => Redacted.value(s)),
				now: now(),
			})
			result = yield* deps
				.send({ url: claim.url, body, signedHeaders, correlationId: claim.deliveryId })
				.pipe(Effect.orElseSucceed((): TransportResult => ({ _tag: "NetworkError", reason: "unknown", durationMs: 0 })))
		}
		const decision = decide({
			result: fromTransport(result),
			attempt: claim.attempt,
			firstAttemptAt: claim.firstAttemptAt,
			now: now(),
			random: deps.random ?? Math.random,
		})
		const recorded = yield* recordDeliveryOutcome(deps.db, { workId, claim, result, decision, now: now() })
		deps.log(
			JSON.stringify({
				level: decision._tag === "Delivered" ? "info" : "warn",
				msg: "delivery attempt",
				deliveryId: claim.deliveryId,
				attempt: claim.attempt,
				outcome: decision._tag,
				recorded: recorded.status,
			}),
		)
		if (recorded.breaker)
			deps.log(
				JSON.stringify({
					level: recorded.breaker === "opened" ? "error" : "info",
					msg: recorded.breaker === "opened" ? "circuit_opened" : "circuit_closed",
					alert: recorded.breaker === "opened",
					destinationId: claim.destinationId,
				}),
			)
		return decision._tag
	})

export const routeOnce = (deps: WorkerDeps, options: WorkerOptions, workId: string) =>
	Effect.gen(function* () {
		const result = yield* routeEvent(
			{
				db: deps.db,
				payloads: deps.payloads,
				registry: deps.registry,
				issuer: deps.issuer,
				...(options.routing.maxPendingMs !== undefined ? { maxPendingMs: options.routing.maxPendingMs } : {}),
				...(options.routing.retryDelayMs !== undefined ? { retryDelayMs: options.routing.retryDelayMs } : {}),
			},
			{ workId, now: (deps.now ?? (() => new Date()))() },
		)
		deps.log(
			JSON.stringify({
				level: result._tag === "Terminal" ? "warn" : "info",
				msg: "routing",
				workId,
				result: result._tag,
				...("state" in result ? { state: result.state } : {}),
			}),
		)
		return result
	})

/** Runs all worker loops until interrupted. Requires a PersistedQueueFactory (Redis store in production). */
export const runWorker = (deps: WorkerDeps, options: WorkerOptions) =>
	Effect.gen(function* () {
		const routeQueue = yield* makeWorkQueue({ name: "route", maxAttempts: 10, retryDelay: Duration.seconds(5) })
		const deliverQueue = yield* makeWorkQueue({ name: "deliver", maxAttempts: 10, retryDelay: Duration.seconds(5) })
		const now = deps.now ?? (() => new Date())

		const relayStep = Effect.gen(function* () {
			const { relayToken, items } = yield* claimOutboxForRelay(deps.db, {
				now: now(),
				limit: options.relay.batch,
				leaseMs: options.relay.leaseMs,
			})
			const published: string[] = []
			const failed: string[] = []
			for (const item of items) {
				const queue = item.kind === "route_event" ? routeQueue : deliverQueue
				const offered = yield* queue
					.offer({ workId: item.workId, dispatchVersion: item.dispatchVersion } as never, {
						id: dispatchId({ workId: item.workId, dispatchVersion: item.dispatchVersion } as never),
					})
					.pipe(Effect.option)
				if (offered._tag === "Some") published.push(item.workId)
				else failed.push(item.workId)
			}
			if (published.length > 0)
				yield* markPublished(deps.db, { workIds: published, relayToken, now: now(), redispatchAfterMs: options.relay.redispatchAfterMs })
			if (failed.length > 0) {
				yield* releaseRelay(deps.db, { workIds: failed, relayToken })
				return yield* Effect.fail(new Error(`queue offer failed for ${failed.length} item(s)`))
			}
			deps.onRelaySuccess?.()
		})

		const consumer = (name: string, queue: typeof routeQueue, handle: (workId: string) => Effect.Effect<unknown, unknown>) =>
			supervised(
				name,
				deps.log,
				queue.take((item) => Effect.uninterruptible(handle(item.workId))),
				Effect.void,
			)

		const recoveryStep = Effect.gen(function* () {
			const recovered = yield* recoverExpiredLeases(deps.db, { now: now(), maxAttempts: options.delivery.maxAttempts })
			if (recovered.retried + recovered.deadLettered > 0)
				deps.log(JSON.stringify({ level: "warn", msg: "recovered expired leases", ...recovered }))
			const stats = yield* workStats(deps.db, now())
			if (stats.oldestDueAgeMs > options.recovery.stalledAfterMs)
				deps.log(JSON.stringify({ level: "error", msg: "stalled_work", alert: true, ...stats }))
		})

		const fibers = [
			yield* Effect.forkScoped(supervised("relay", deps.log, relayStep, Effect.sleep(Duration.millis(options.relay.pollMs)))),
			yield* Effect.forkScoped(supervised("recovery", deps.log, recoveryStep, Effect.sleep(Duration.millis(options.recovery.intervalMs)))),
			...(yield* Effect.forEach(Array.from({ length: options.routing.concurrency }), () =>
				Effect.forkScoped(consumer("routing", routeQueue, (workId) => routeOnce(deps, options, workId))),
			)),
			...(yield* Effect.forEach(Array.from({ length: options.delivery.concurrency }), () =>
				Effect.forkScoped(consumer("delivery", deliverQueue, (workId) => deliverOnce(deps, options, workId))),
			)),
		]
		deps.log(
			JSON.stringify({
				level: "info",
				msg: "worker started",
				routing: options.routing.concurrency,
				delivery: options.delivery.concurrency,
			}),
		)
		yield* Fiber.joinAll(fibers)
	})
