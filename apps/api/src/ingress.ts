/**
 * WG-013 (AIR-1848): public webhook request pipeline.
 *
 *   resolve source (public id) ─► verify (provider adapter, source secrets) ─► normalize
 *     ─► store encrypted payload ─► accept event (one transaction) ─► 200 only after commit
 *
 * Status codes: 200 committed new / duplicate / quarantined / conflict · 401 missing or invalid signature
 * · 404 unknown source (or provider mismatch, or disabled source) · 413 oversize (body-limit middleware)
 * · 503 transient storage/secret/database failure or per-source overload. Responses carry no internals.
 *
 * No destination, Redis or external ownership lookup happens here (spec invariant 3).
 */
import { Cause, Effect, Exit, Option, Schema } from "effect"
import type { ManagedRuntime } from "effect"
import { SourcePublicId } from "@webhook-gateway/contracts"
import { EventRepository, PayloadStore, ProviderRegistry, SourceRepository, type SecretStore } from "@webhook-gateway/core"
import type { LogSink } from "./logging.ts"
import type { IngressHandler, IngressRequest } from "./types.ts"

export type IngressServices = SourceRepository | EventRepository | PayloadStore | ProviderRegistry | SecretStore

type Decision =
	| {
			readonly _tag: "Committed"
			readonly status: "accepted" | "duplicate" | "quarantined" | "conflict"
			readonly eventId: string
			readonly sourceId: string
	  }
	| { readonly _tag: "NotFound" }

const json = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

const sha256Hex = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

const isPublicId = Schema.is(SourcePublicId)

export const ingressProgram = (request: IngressRequest) =>
	Effect.gen(function* () {
		const registry = yield* ProviderRegistry
		const adapter = registry.get(request.provider)
		if (Option.isNone(adapter) || !isPublicId(request.sourcePublicId)) return { _tag: "NotFound" } as Decision

		const sources = yield* SourceRepository
		const source = yield* sources.findByPublicId(request.sourcePublicId)
		// A URL for one provider can never authenticate a source of another provider; disabled sources are gone.
		if (Option.isNone(source) || source.value.provider !== adapter.value.provider || source.value.status === "disabled") {
			return { _tag: "NotFound" } as Decision
		}

		const verified = yield* adapter.value.verify(
			{ headers: request.headers, body: request.body, receivedAt: request.receivedAt },
			source.value,
		)
		const outcome = yield* adapter.value.normalize(verified, source.value)
		const payloads = yield* PayloadStore
		const payload = yield* payloads.put(verified.body, { scope: `${source.value.id}:${verified.externalKey}` })
		const events = yield* EventRepository
		const accepted = yield* events.accept({
			source: source.value,
			verified,
			outcome,
			receivedAt: request.receivedAt,
			rawDigest: sha256Hex(verified.body),
			payload,
		})
		// A duplicate references the previously committed payload. Never unlink after an ambiguous DB failure.
		if (accepted._tag === "Duplicate" && payload._tag === "File" && payloads.discardUncommitted)
			yield* payloads.discardUncommitted(payload.ref)
		const status = ({ Accepted: "accepted", Duplicate: "duplicate", Quarantined: "quarantined", Conflict: "conflict" } as const)[
			accepted._tag
		]
		return { _tag: "Committed", status, eventId: accepted.eventId, sourceId: source.value.id } as Decision
	})

export interface IngressOptions {
	/** Layer build failures (e.g. missing payload keys) surface as 503, never as acceptance. */
	readonly runtime: ManagedRuntime.ManagedRuntime<IngressServices, unknown>
	/** Concurrent in-flight requests allowed per source before answering 503 (temporary overload). */
	readonly perSourceConcurrency?: number
	readonly log?: LogSink
}

const stdout: LogSink = (line) => process.stdout.write(`${line}\n`)

export const makeIngressHandler = (options: IngressOptions): IngressHandler => {
	const inFlight = new Map<string, number>()
	const limit = options.perSourceConcurrency ?? 64
	const log = options.log ?? stdout

	return async (request) => {
		const key = `${request.provider}/${request.sourcePublicId}`
		const current = inFlight.get(key) ?? 0
		if (current >= limit) return json(503, { error: "overloaded" }, { "retry-after": "1" })
		inFlight.set(key, current + 1)
		try {
			const exit = await options.runtime.runPromiseExit(ingressProgram(request).pipe(Effect.timeout(5000)))
			if (Exit.isSuccess(exit)) {
				const decision = exit.value
				if (decision._tag === "NotFound") return json(404, { error: "not_found" })
				log(
					JSON.stringify({
						level: decision.status === "conflict" ? "warn" : "info",
						msg: "event committed",
						requestId: request.requestId,
						provider: request.provider,
						sourceId: decision.sourceId,
						eventId: decision.eventId,
						status: decision.status,
					}),
				)
				return json(200, { status: decision.status })
			}
			const failure = Cause.findErrorOption(exit.cause)
			const tag = Option.isSome(failure) ? (failure.value as { _tag?: string })._tag : undefined
			if (tag === "InvalidSignature") return json(401, { error: "invalid_signature" })
			log(
				JSON.stringify({
					level: "error",
					msg: "ingress unavailable",
					requestId: request.requestId,
					provider: request.provider,
					cause: tag ?? "defect",
				}),
			)
			return json(503, { error: "temporarily_unavailable" }, { "retry-after": "5" })
		} finally {
			const remaining = (inFlight.get(key) ?? 1) - 1
			if (remaining <= 0) inFlight.delete(key)
			else inFlight.set(key, remaining)
		}
	}
}
