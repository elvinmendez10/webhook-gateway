/**
 * WG-026 (AIR-1860): signed HTTP transport for one delivery attempt.
 * Target home: apps/worker delivery adapter (port defined in packages/core).
 *
 * Guarantees:
 * - HTTPS only (plain HTTP only when explicitly allowed, for local fixture receivers).
 * - No credentials in URLs; redirects are never followed (3xx is returned to the retry policy).
 * - Bounded time (default 10s for the whole exchange) and bounded response read (default 4 KiB).
 * - Response content and headers are never returned or logged; only status, Retry-After and byte count.
 * - Effect interruption aborts the in-flight request (AbortSignal).
 * - Success is only ever decided by the caller from an observed 2xx status.
 *
 * Approved-destination and active-secret checks happen in WG-025/026 delivery code right before
 * calling this, using PG state for the attempt.
 */
import { Data, Duration, Effect, Option } from "effect"
import type { SignedHeaders } from "../security/standard-webhooks.ts"

export class TransportConfigError extends Data.TaggedError("TransportConfigError")<{
	readonly reason: "invalid_url" | "insecure_url" | "credentials_in_url"
}> {}

export type NetworkFailure = "timeout" | "connection" | "tls" | "unknown"

export type TransportResult =
	| {
			readonly _tag: "Response"
			readonly status: number
			/** Raw Retry-After header value (interpreted by the retry policy), if any. */
			readonly retryAfter: string | undefined
			/** Bytes of response body read before stopping (bounded); content itself is discarded. */
			readonly bodyBytesRead: number
			readonly durationMs: number
	  }
	| {
			readonly _tag: "NetworkError"
			readonly reason: NetworkFailure
			readonly durationMs: number
	  }

export interface SendWebhookInput {
	readonly url: string
	/** Immutable serialized body; sent exactly as signed. */
	readonly body: string
	readonly signedHeaders: SignedHeaders
	/** Optional correlation id for the receiver's logs (no secrets, no payload data). */
	readonly correlationId?: string
	readonly timeout?: Duration.Input
	readonly maxResponseBytes?: number
	/** Only for local development/test receivers. Never enable in production config. */
	readonly allowInsecureHttp?: boolean
}

export const USER_AGENT = "webhook-gateway/0.1"

const validateUrl = (raw: string, allowInsecureHttp: boolean): Effect.Effect<URL, TransportConfigError> =>
	Effect.suspend(() => {
		let url: URL
		try {
			url = new URL(raw)
		} catch {
			return Effect.fail(new TransportConfigError({ reason: "invalid_url" }))
		}
		if (url.username || url.password) return Effect.fail(new TransportConfigError({ reason: "credentials_in_url" }))
		if (url.protocol === "https:") return Effect.succeed(url)
		if (url.protocol === "http:" && allowInsecureHttp) return Effect.succeed(url)
		return Effect.fail(new TransportConfigError({ reason: "insecure_url" }))
	})

const classifyNetworkError = (error: unknown): NetworkFailure => {
	const text = `${(error as { code?: unknown })?.code ?? ""} ${(error as Error)?.message ?? ""}`.toUpperCase()
	if (text.includes("TIMEOUT") || text.includes("ABORT")) return "timeout"
	if (/CERT|TLS|SSL|SELF_SIGNED|HOSTNAME/.test(text)) return "tls"
	if (/ECONNREFUSED|CONNECTIONREFUSED|ECONNRESET|CONNECTIONCLOSED|ENOTFOUND|EAI_AGAIN|FAILED TO OPEN SOCKET|UNABLE TO CONNECT|EHOSTUNREACH|ENETUNREACH|SOCKET/.test(text)) {
		return "connection"
	}
	return "unknown"
}

/** Reads at most `limit` bytes, then cancels the stream. Content is discarded. */
const drainBounded = async (response: Response, limit: number): Promise<number> => {
	if (!response.body) return 0
	const reader = response.body.getReader()
	let total = 0
	try {
		while (total < limit) {
			const { done, value } = await reader.read()
			if (done) break
			total += value.byteLength
		}
	} finally {
		await reader.cancel().catch(() => undefined)
	}
	return Math.min(total, limit)
}

export const sendWebhook = (input: SendWebhookInput): Effect.Effect<TransportResult, TransportConfigError> =>
	Effect.gen(function* () {
		const url = yield* validateUrl(input.url, input.allowInsecureHttp ?? false)
		const limit = input.maxResponseBytes ?? 4096
		const timeout = input.timeout ?? Duration.seconds(10)
		const startedAt = performance.now()
		const elapsed = () => Math.round(performance.now() - startedAt)

		const headers: Record<string, string> = {
			"content-type": "application/json",
			"user-agent": USER_AGENT,
			...input.signedHeaders,
		}
		if (input.correlationId) headers["x-gateway-correlation-id"] = input.correlationId

		const exchange = Effect.tryPromise({
			try: async (signal) => {
				const response = await fetch(url, {
					method: "POST",
					headers,
					body: input.body,
					redirect: "manual",
					signal,
					// Never attach ambient credentials or reuse cookies.
					credentials: "omit",
				})
				const bodyBytesRead = await drainBounded(response, limit)
				const result: TransportResult = {
					_tag: "Response",
					status: response.status,
					retryAfter: response.headers.get("retry-after") ?? undefined,
					bodyBytesRead,
					durationMs: elapsed(),
				}
				return result
			},
			catch: (error) => error,
		})

		const outcome = yield* exchange.pipe(
			Effect.timeoutOption(timeout),
			Effect.map(
				Option.getOrElse((): TransportResult => ({ _tag: "NetworkError", reason: "timeout", durationMs: elapsed() })),
			),
			Effect.catch((error) =>
				Effect.succeed<TransportResult>({ _tag: "NetworkError", reason: classifyNetworkError(error), durationMs: elapsed() }),
			),
		)
		return outcome
	})
